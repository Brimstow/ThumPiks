/**
 * Communications / Email Module Public API
 *
 * Feature modules MUST import email delivery through this entrypoint
 * (never deep internals or the `resend` SDK directly).
 */

export {
  EmailService,
  buildDigestIdempotencyKey,
  EMAIL_ADDRESSES,
} from './email.service';
export type { SendTransactionalParams, EmailSendResult } from './email.service';
