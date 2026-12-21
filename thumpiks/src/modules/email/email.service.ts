/**
 * Communications / Email Module Service
 *
 * Owns transactional email orchestration, Prisma EmailLog persistence,
 * exponential-backoff retries, deterministic digest idempotency keys,
 * and Resend webhook reconciliation.
 *
 * Delegates actual wire delivery to the cross-cutting EmailTransport
 * (`getService('email')` from src/services/email.service.ts) so:
 * - Zero direct `resend` SDK imports exist outside src/services/email.service.ts
 * - Dependency arrows strictly flow modules -> services
 * - Every feature module gets uniform EmailLog tracking and retries
 */

import crypto from 'crypto';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { getFrontendUrl } from '../../utils/env';
import { getService } from '../../utils/service-factory';
import {
  DEFAULT_FROM_NAME,
  EMAIL_ADDRESSES,
  EmailTag,
  EmailTransport,
  isRetryableEmailError,
} from '../../services/email.service';
import { escapeHtml } from '../../services/email-templates';

export { EMAIL_ADDRESSES };

const FROM_NAME = process.env.FROM_NAME || DEFAULT_FROM_NAME;
const MAX_RETRY_DELAY_MS = 30_000;
const RETRY_JITTER_RATIO = 0.3;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 1000;
const IDEMPOTENCY_HASH_LENGTH = 16;

interface EmailOptions {
  from?: string | undefined;
  fromName?: string | undefined;
}

interface RetryConfig {
  maxRetries: number;
  baseDelay: number;
}

export interface EmailSendResult {
  success: boolean;
  messageId?: string | undefined;
  error?: string | undefined;
}

export interface SendTransactionalParams {
  to: string | string[];
  subject: string;
  html: string;
  text?: string | undefined;
  replyTo?: string | undefined;
  from?: string | undefined;
  fromName?: string | undefined;
  emailType: string;
  userId?: string | undefined;
  idempotencyKey?: string | undefined;
  tags?: EmailTag[] | undefined;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: DEFAULT_MAX_RETRIES,
  baseDelay: DEFAULT_BASE_DELAY_MS,
};

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

const getRetryDelay = (attempt: number, baseDelay: number): number => {
  const exponentialDelay = baseDelay * Math.pow(2, attempt - 1);
  const jitter = Math.random() * RETRY_JITTER_RATIO * exponentialDelay;
  return Math.min(exponentialDelay + jitter, MAX_RETRY_DELAY_MS);
};

/**
 * Deterministic idempotency key for scheduled digests so retries within
 * Resend's 24-hour window never double-send.
 */
export function buildDigestIdempotencyKey(
  period: string,
  endDate: Date,
  recipients: string[]
): string {
  const datePart = endDate.toISOString().slice(0, 10);
  const normalizedRecipients = [...recipients].sort().join(',');
  const hash = crypto
    .createHash('sha256')
    .update(normalizedRecipients)
    .digest('hex')
    .slice(0, IDEMPOTENCY_HASH_LENGTH);
  return `${period}-digest/${datePart}/${hash}`;
}

interface TransportSender {
  send: EmailTransport['send'];
}

const getDefaultSender = (): TransportSender => getService('email');

const updateEmailLog = async (
  providerMessageId: string,
  updates: {
    status?: string;
    deliveredAt?: Date;
    failedAt?: Date;
    errorMessage?: string;
    errorCode?: string;
    bounceReason?: string | null;
    retryCount?: number;
  }
) => {
  try {
    const prisma = getPrisma();
    const data: Record<string, unknown> = { ...updates };
    if (updates.bounceReason !== undefined) {
      data.bounceReason = updates.bounceReason;
    }
    await prisma.emailLog.updateMany({
      where: { providerMessageId },
      data,
    });
  } catch (logError) {
    logger.error('Failed to update email log', logError as Error, {
      providerMessageId,
    });
  }
};

const createLogEntrySafely = async (data: {
  emailType: string;
  recipientEmail: string;
  fromEmail: string;
  subject: string;
  maxRetries: number;
  userId?: string | undefined;
}): Promise<{ id: string } | null> => {
  try {
    const prisma = getPrisma();
    return await prisma.emailLog.create({
      data: {
        emailType: data.emailType,
        recipientEmail: data.recipientEmail,
        fromEmail: data.fromEmail,
        subject: data.subject,
        status: 'pending',
        maxRetries: data.maxRetries,
        retryCount: 0,
        ...(data.userId ? { userId: data.userId } : {}),
      },
    });
  } catch (error) {
    logger.error('Failed to create email log entry', error as Error, {
      emailType: data.emailType,
      recipientEmail: data.recipientEmail,
    });
    return null;
  }
};

const finalizeLogEntry = async (
  logEntryId: string | undefined,
  data: Record<string, unknown>
): Promise<void> => {
  if (!logEntryId) {
    return;
  }
  try {
    const prisma = getPrisma();
    await prisma.emailLog.update({
      where: { id: logEntryId },
      data,
    });
  } catch (error) {
    logger.error('Failed to finalize email log entry', error as Error, {
      logEntryId,
    });
  }
};

interface AttemptFailure {
  message: string;
  code: string | null;
  error?: Error | undefined;
}

const createRecoverySentLogSafely = async (data: {
  emailType: string;
  recipientEmail: string;
  fromEmail: string;
  subject: string;
  maxRetries: number;
  retryCount: number;
  providerMessageId: string | null;
  userId?: string | undefined;
}): Promise<void> => {
  try {
    const prisma = getPrisma();
    await prisma.emailLog.create({
      data: {
        emailType: data.emailType,
        recipientEmail: data.recipientEmail,
        fromEmail: data.fromEmail,
        subject: data.subject,
        status: 'sent',
        providerMessageId: data.providerMessageId,
        sentAt: new Date(),
        maxRetries: data.maxRetries,
        retryCount: data.retryCount,
        ...(data.userId ? { userId: data.userId } : {}),
      },
    });
  } catch (error) {
    logger.error('Failed to recover sent email log entry', error as Error, {
      emailType: data.emailType,
      recipientEmail: data.recipientEmail,
      providerMessageId: data.providerMessageId,
    });
  }
};

const sendEmailWithRetry = async (
  emailData: {
    from: string;
    to: string[];
    subject: string;
    html: string;
    text?: string | undefined;
    replyTo?: string | undefined;
    idempotencyKey?: string | undefined;
    tags?: EmailTag[] | undefined;
  },
  logData: {
    userId?: string | undefined;
    emailType: string;
    recipientEmail: string;
    fromEmail: string;
    subject: string;
  },
  retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG,
  sender: TransportSender = getDefaultSender()
): Promise<EmailSendResult> => {
  let lastFailure: AttemptFailure | null = null;
  let attemptsMade = 0;

  const logEntry = await createLogEntrySafely({
    emailType: logData.emailType,
    recipientEmail: logData.recipientEmail,
    fromEmail: logData.fromEmail,
    subject: logData.subject,
    maxRetries: retryConfig.maxRetries,
    userId: logData.userId,
  });

  for (let attempt = 1; attempt <= retryConfig.maxRetries; attempt++) {
    attemptsMade = attempt;
    try {
      const result = await sender.send({
        from: emailData.from,
        to: emailData.to,
        subject: emailData.subject,
        html: emailData.html,
        ...(emailData.text !== undefined ? { text: emailData.text } : {}),
        ...(emailData.replyTo ? { replyTo: emailData.replyTo } : {}),
        ...(emailData.idempotencyKey
          ? { idempotencyKey: emailData.idempotencyKey }
          : {}),
        ...(emailData.tags ? { tags: emailData.tags } : {}),
      });

      if (result.success) {
        if (logEntry?.id) {
          await finalizeLogEntry(logEntry.id, {
            status: 'sent',
            providerMessageId: result.messageId || null,
            sentAt: new Date(),
            retryCount: attempt - 1,
          });
        } else {
          // Best-effort post-send recovery so webhook reconciliation still has an EmailLog row
          await createRecoverySentLogSafely({
            emailType: logData.emailType,
            recipientEmail: logData.recipientEmail,
            fromEmail: logData.fromEmail,
            subject: logData.subject,
            maxRetries: retryConfig.maxRetries,
            retryCount: attempt - 1,
            providerMessageId: result.messageId || null,
            userId: logData.userId,
          });
        }

        logger.info(`Email sent successfully on attempt ${attempt}`, {
          emailType: logData.emailType,
          recipientEmail: logData.recipientEmail,
          messageId: result.messageId,
          attempt,
        });

        return { success: true, messageId: result.messageId };
      }

      lastFailure = {
        message: result.error || 'Unknown error',
        code: result.statusCode?.toString() ?? null,
      };
      const retryable =
        result.retryable ?? isRetryableEmailError(undefined, result.statusCode);

      logger.warn(`Email send attempt ${attempt} failed`, {
        emailType: logData.emailType,
        recipientEmail: logData.recipientEmail,
        error: result.error,
        isRetryable: retryable,
        attempt,
      });

      if (!retryable || attempt === retryConfig.maxRetries) {
        break;
      }

      await sleep(getRetryDelay(attempt, retryConfig.baseDelay));
    } catch (error: unknown) {
      const errObj = error as {
        code?: string;
        statusCode?: number;
        responseCode?: number;
      } | null;
      const message = error instanceof Error ? error.message : String(error);
      lastFailure = {
        message,
        code:
          errObj?.statusCode?.toString() ??
          errObj?.responseCode?.toString() ??
          errObj?.code ??
          null,
        error: error instanceof Error ? error : undefined,
      };
      const isRetryable = isRetryableEmailError(error);

      logger.warn(`Email send attempt ${attempt} threw`, {
        emailType: logData.emailType,
        recipientEmail: logData.recipientEmail,
        error: message,
        isRetryable,
        attempt,
      });

      if (!isRetryable || attempt === retryConfig.maxRetries) {
        break;
      }

      await sleep(getRetryDelay(attempt, retryConfig.baseDelay));
    }
  }

  const errorMessage = lastFailure?.message || 'Unknown error';
  const errorCode = lastFailure?.code ?? null;

  await finalizeLogEntry(logEntry?.id, {
    status: 'failed',
    errorMessage: errorMessage || null,
    errorCode,
    failedAt: new Date(),
    retryCount: Math.max(0, attemptsMade - 1),
  });

  logger.error(
    `Email failed after ${attemptsMade} attempt(s)`,
    lastFailure?.error ?? new Error(errorMessage),
    {
      emailType: logData.emailType,
      recipientEmail: logData.recipientEmail,
    }
  );

  return { success: false, error: errorMessage };
};

export class EmailService {
  /**
   * Generic transactional send used by feature modules (contact, digest, etc.).
   * Ensures uniform EmailLog persistence, retries, idempotency, and verified sender domain.
   */
  static async sendTransactional(
    params: SendTransactionalParams,
    sender?: TransportSender
  ): Promise<EmailSendResult> {
    const recipients = Array.isArray(params.to) ? params.to : [params.to];
    if (recipients.length === 0) {
      return { success: false, error: 'No recipients provided' };
    }

    const fromEmail = params.from || EMAIL_ADDRESSES.noreply;
    const fromName = params.fromName || FROM_NAME;
    const formattedFrom = fromEmail.includes('<')
      ? fromEmail
      : `${fromName} <${fromEmail}>`;

    return sendEmailWithRetry(
      {
        from: formattedFrom,
        to: recipients,
        subject: params.subject,
        html: params.html,
        text: params.text,
        replyTo: params.replyTo,
        idempotencyKey: params.idempotencyKey,
        tags: params.tags,
      },
      {
        userId: params.userId,
        emailType: params.emailType,
        recipientEmail: recipients.join(','),
        fromEmail,
        subject: params.subject,
      },
      DEFAULT_RETRY_CONFIG,
      sender
    );
  }

  static async sendPasswordResetEmail(
    email: string,
    resetToken: string,
    userId?: string | undefined,
    options?: EmailOptions
  ): Promise<EmailSendResult> {
    const resetUrl = `${getFrontendUrl()}/reset-password?token=${resetToken}`;
    const fromEmail = options?.from || EMAIL_ADDRESSES.noreply;
    const fromName = options?.fromName || FROM_NAME;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #333;">Password Reset Request</h2>
        <p>Hello,</p>
        <p>You have requested to reset your password. Please click the button below to reset your password:</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${resetUrl}" 
             style="background-color: #007bff; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; display: inline-block;">
            Reset Password
          </a>
        </div>
        <p>Or copy and paste this link into your browser:</p>
        <p style="word-break: break-all; color: #666;">${resetUrl}</p>
        <p>This link will expire in 1 hour.</p>
        <p>If you did not request a password reset, please ignore this email.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
        <p style="color: #999; font-size: 12px;">Thanks,<br>The ${escapeHtml(FROM_NAME)} Team</p>
      </div>
    `;

    return EmailService.sendTransactional({
      from: fromEmail,
      fromName,
      to: [email],
      subject: 'Reset Your Password',
      html,
      userId,
      emailType: 'password_reset',
    });
  }

  static async sendWelcomeEmail(
    email: string,
    name: string,
    userId?: string | undefined,
    options?: EmailOptions
  ): Promise<EmailSendResult> {
    const fromEmail = options?.from || EMAIL_ADDRESSES.welcome;
    const fromName = options?.fromName || FROM_NAME;
    const dashboardUrl = `${getFrontendUrl()}/dashboard`;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #333;">Welcome to ${escapeHtml(FROM_NAME)}!</h2>
        <p>Hello ${escapeHtml(name || 'there')},</p>
        <p>Welcome to ${escapeHtml(FROM_NAME)}! We're excited to have you on board.</p>
        <p>Get started by exploring your dashboard:</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${dashboardUrl}" 
             style="background-color: #007bff; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; display: inline-block;">
            Go to Dashboard
          </a>
        </div>
        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
        <p style="color: #999; font-size: 12px;">Thanks,<br>The ${escapeHtml(FROM_NAME)} Team</p>
      </div>
    `;

    return EmailService.sendTransactional({
      from: fromEmail,
      fromName,
      to: [email],
      subject: `Welcome to ${FROM_NAME}!`,
      html,
      userId,
      emailType: 'welcome',
    });
  }

  static async sendVerificationEmail(
    email: string,
    name: string,
    token: string,
    userId?: string | undefined,
    options?: EmailOptions
  ): Promise<EmailSendResult> {
    const fromEmail = options?.from || EMAIL_ADDRESSES.noreply;
    const fromName = options?.fromName || FROM_NAME;
    const verificationUrl = `${getFrontendUrl()}/verify-email/${token}`;

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #333;">Verify Your Email Address</h2>
        <p>Hello ${escapeHtml(name || 'there')},</p>
        <p>Thank you for registering with ${escapeHtml(FROM_NAME)}! To complete your registration and unlock all features, please verify your email address by clicking the button below:</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${verificationUrl}" 
             style="background-color: #007bff; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; display: inline-block;">
            Verify Email
          </a>
        </div>
        <p>Or copy and paste this link into your browser:</p>
        <p style="word-break: break-all; color: #666;">${verificationUrl}</p>
        <p>This link will expire in 24 hours.</p>
        <p>If you did not create an account, please ignore this email.</p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
        <p style="color: #999; font-size: 12px;">Thanks,<br>The ${escapeHtml(FROM_NAME)} Team</p>
      </div>
    `;

    return EmailService.sendTransactional({
      from: fromEmail,
      fromName,
      to: [email],
      subject: 'Verify Your Email Address',
      html,
      userId,
      emailType: 'verification',
    });
  }

  static async handleWebhook(payload: {
    type: string;
    email: string;
    messageId?: string;
    reason?: string;
    bounceType?: string;
  }): Promise<void> {
    const { type, email, messageId, reason, bounceType } = payload;

    logger.info('Received email webhook', { type, email, messageId });

    if (!messageId) {
      logger.warn('Webhook received without messageId', { type, email });
      return;
    }

    switch (type) {
      case 'email.sent':
        await updateEmailLog(messageId, { status: 'sent' });
        break;

      case 'email.delivered':
        await updateEmailLog(messageId, {
          status: 'delivered',
          deliveredAt: new Date(),
        });
        break;

      case 'email.delivery_delayed':
        await updateEmailLog(messageId, {
          status: 'failed',
          errorMessage: 'Delivery delayed',
        });
        break;

      case 'email.bounced': {
        const isHardBounce = bounceType === 'hard';
        await updateEmailLog(messageId, {
          status: isHardBounce ? 'bounced' : 'failed',
          bounceReason: reason || null,
          failedAt: new Date(),
        });

        if (isHardBounce) {
          const prisma = getPrisma();
          const emailLog = await prisma.emailLog.findFirst({
            where: { providerMessageId: messageId },
            include: { User: true },
          });

          if (emailLog?.User) {
            logger.warn(`Hard bounce received for user ${emailLog.User.id}`, {
              email,
              reason,
            });
          }
        }
        break;
      }

      case 'email.complained':
        await updateEmailLog(messageId, {
          status: 'failed',
          bounceReason: 'Spam complaint',
          failedAt: new Date(),
        });
        logger.warn(`Spam complaint received for email ${email}`);
        break;

      case 'email.failed':
        await updateEmailLog(messageId, {
          status: 'failed',
          errorMessage: reason || 'Email failed to send',
          failedAt: new Date(),
        });
        break;

      default:
        logger.info(`Unhandled webhook type: ${type}`, { email, messageId });
    }
  }

  static async getDeliveryStats(userId?: string): Promise<{
    total: number;
    sent: number;
    delivered: number;
    failed: number;
    bounced: number;
  }> {
    const prisma = getPrisma();
    const where = userId ? { userId } : {};

    const [total, sent, delivered, failed, bounced] = await Promise.all([
      prisma.emailLog.count({ where }),
      prisma.emailLog.count({ where: { ...where, status: 'sent' } }),
      prisma.emailLog.count({ where: { ...where, status: 'delivered' } }),
      prisma.emailLog.count({ where: { ...where, status: 'failed' } }),
      prisma.emailLog.count({ where: { ...where, status: 'bounced' } }),
    ]);

    return { total, sent, delivered, failed, bounced };
  }
}
