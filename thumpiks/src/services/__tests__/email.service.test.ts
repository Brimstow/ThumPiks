// ── Mocks (hoisted) ─────────────────────────────────────────────────

const mockResendSend = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: {
      send: mockResendSend,
    },
  })),
}));

const mockSendMail = jest.fn().mockResolvedValue({ messageId: 'smtp-msg-id' });
const mockVerify = jest.fn().mockResolvedValue(true);
const mockClose = jest.fn();
jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(() => ({
      sendMail: mockSendMail,
      verify: mockVerify,
      close: mockClose,
    })),
  },
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// ── Imports ──────────────────────────────────────────────────────────

import {
  EMAIL_ADDRESSES,
  EmailService,
  NoopTransport,
  ResendTransport,
  SmtpTransport,
  createEmailTransport,
  isRetryableEmailError,
  resolveDefaultFrom,
  stripHtmlToText,
} from '../email.service';

// ── Tests ────────────────────────────────────────────────────────────

describe('EmailService & Transports', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    (
      EmailService as unknown as { instance: EmailService | undefined }
    ).instance = undefined;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('getInstance (test mode default)', () => {
    it('returns singleton instance', () => {
      process.env.NODE_ENV = 'test';
      const a = EmailService.getInstance();
      const b = EmailService.getInstance();
      expect(a).toBe(b);
    });

    it('returns mock success in test environment without sending', async () => {
      process.env.NODE_ENV = 'test';
      const service = EmailService.getInstance();

      const result = await service.send({
        to: 'user@test.com',
        subject: 'Test',
        html: '<p>Hello</p>',
      });

      expect(result.success).toBe(true);
      expect(result.messageId).toMatch(/^mock-/);
    });

    it('reports initialization status including transport name', () => {
      process.env.NODE_ENV = 'test';
      const status = EmailService.getInstance().getStatus();

      expect(status).toHaveProperty('initialized');
      expect(status).toHaveProperty('transport', 'noop');
      expect(status).toHaveProperty('error');
      expect(status).toHaveProperty('host');
    });

    it('healthCheck returns false when transport is noop', async () => {
      process.env.NODE_ENV = 'test';
      expect(await EmailService.getInstance().healthCheck()).toBe(false);
    });
  });

  describe('ResendTransport', () => {
    it('sends email with replyTo, tags, and idempotencyKey', async () => {
      mockResendSend.mockResolvedValue({
        data: { id: 're_123' },
        error: null,
      });

      const transport = new ResendTransport('re_test_key');
      const result = await transport.send({
        to: ['a@test.com'],
        subject: 'Digest',
        html: '<p>Hi</p>',
        replyTo: 'reply@test.com',
        idempotencyKey: 'weekly-digest/2026-12-20/abc',
        tags: [{ name: 'category', value: 'digest' }],
      });

      expect(result).toEqual({ success: true, messageId: 're_123' });
      expect(mockResendSend).toHaveBeenCalledWith(
        {
          from: expect.stringContaining(EMAIL_ADDRESSES.noreply),
          to: ['a@test.com'],
          subject: 'Digest',
          html: '<p>Hi</p>',
          replyTo: 'reply@test.com',
          tags: [{ name: 'category', value: 'digest' }],
        },
        { idempotencyKey: 'weekly-digest/2026-12-20/abc' }
      );
    });

    it('marks 429 and 5xx Resend errors retryable and 403/409 non-retryable', async () => {
      const transport = new ResendTransport('re_test_key');

      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { message: 'rate limited', statusCode: 429 },
      });
      const r429 = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(r429.success).toBe(false);
      expect(r429.retryable).toBe(true);

      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { message: 'upstream error', statusCode: 503 },
      });
      const r503 = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(r503.success).toBe(false);
      expect(r503.retryable).toBe(true);

      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { message: 'forbidden', statusCode: 403 },
      });
      const r403 = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(r403.success).toBe(false);
      expect(r403.retryable).toBe(false);

      mockResendSend.mockResolvedValueOnce({
        data: null,
        error: { message: 'invalid idempotent', statusCode: 409 },
      });
      const r409 = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(r409.success).toBe(false);
      expect(r409.retryable).toBe(false);
    });

    it('healthCheck succeeds without calling domains.list (sending_access safe)', async () => {
      const transport = new ResendTransport('re_sending_only_key');
      expect(await transport.healthCheck()).toBe(true);
      expect(await new ResendTransport('   ').healthCheck()).toBe(false);
      await expect(transport.disconnect()).resolves.toBeUndefined();
    });

    it('catches thrown network errors and marks them retryable', async () => {
      mockResendSend.mockRejectedValueOnce(
        Object.assign(new Error('network reset'), { code: 'ECONNRESET' })
      );
      const transport = new ResendTransport('re_test_key');
      const result = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(result.success).toBe(false);
      expect(result.retryable).toBe(true);
      expect(result.error).toContain('network reset');
    });
  });

  describe('SmtpTransport', () => {
    it('sends mail and verifies when configured', async () => {
      const transport = new SmtpTransport({
        EMAIL_HOST: 'smtp.local',
        EMAIL_PORT: '587',
        EMAIL_USER: 'user',
        EMAIL_PASSWORD: 'secret',
      });

      expect(transport.isConfigured).toBe(true);
      const res = await transport.send({
        to: 'u@test.com',
        subject: 'Hello',
        html: '<p>Hi</p>',
      });
      expect(res).toEqual({ success: true, messageId: 'smtp-msg-id' });
      expect(await transport.healthCheck()).toBe(true);
      await transport.disconnect();
      expect(mockClose).toHaveBeenCalled();
    });

    it('reports missing config cleanly', async () => {
      const transport = new SmtpTransport({});
      expect(transport.isConfigured).toBe(false);
      const res = await transport.send({
        to: 'u@test.com',
        subject: 'Hello',
        html: '<p>Hi</p>',
      });
      expect(res.success).toBe(false);
      expect(res.retryable).toBe(false);
    });
  });

  describe('createEmailTransport selection', () => {
    it('prefers Resend when RESEND_API_KEY is set in production', () => {
      const transport = createEmailTransport({
        NODE_ENV: 'production',
        RESEND_API_KEY: 're_prod_key',
      });
      expect(transport.name).toBe('resend');
    });

    it('uses SMTP when EMAIL_TRANSPORT=smtp is explicitly requested', () => {
      const transport = createEmailTransport({
        NODE_ENV: 'production',
        EMAIL_TRANSPORT: 'smtp',
        RESEND_API_KEY: 're_prod_key',
        EMAIL_HOST: 'mailpit',
        EMAIL_USER: 'u',
        EMAIL_PASSWORD: 'p',
      });
      expect(transport.name).toBe('smtp');
    });

    it('returns non-test noop when unconfigured', async () => {
      const transport = createEmailTransport({ NODE_ENV: 'production' });
      expect(transport.name).toBe('noop');
      const res = await transport.send({
        to: 'u@test.com',
        subject: 'S',
        html: 'H',
      });
      expect(res.success).toBe(false);
      expect(res.retryable).toBe(false);
    });
  });

  describe('EmailAuditObserver hook', () => {
    it('notifies observer after send without coupling transport to modules/', async () => {
      const observer = jest.fn();
      const service = new EmailService(new NoopTransport(true));
      service.setAuditObserver(observer);

      await service.send({
        to: 'admin@test.com',
        subject: 'Alert',
        html: '<p>Alert</p>',
      });

      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          to: ['admin@test.com'],
          subject: 'Alert',
          transport: 'noop',
          result: expect.objectContaining({ success: true }),
        })
      );
    });

    it('swallows observer errors so delivery result is unaffected', async () => {
      const service = new EmailService(new NoopTransport(true));
      service.setAuditObserver(() => {
        throw new Error('observer boom');
      });

      const result = await service.send({
        to: 'admin@test.com',
        subject: 'Alert',
        html: '<p>Alert</p>',
      });
      expect(result.success).toBe(true);
    });
  });

  describe('pure helpers', () => {
    it('resolveDefaultFrom uses verified notify.thumpiks.com domain', () => {
      expect(resolveDefaultFrom({})).toBe(
        `ThumPiks <${EMAIL_ADDRESSES.noreply}>`
      );
    });

    it('isRetryableEmailError classifies HTTP and network codes correctly', () => {
      expect(isRetryableEmailError(undefined, 429)).toBe(true);
      expect(isRetryableEmailError(undefined, 503)).toBe(true);
      expect(isRetryableEmailError(undefined, 400)).toBe(false);
      expect(isRetryableEmailError(undefined, 401)).toBe(false);
      expect(isRetryableEmailError(undefined, 409)).toBe(false);
      expect(isRetryableEmailError({ code: 'ECONNRESET' })).toBe(true);
      expect(isRetryableEmailError(null)).toBe(false);
    });

    it('stripHtmlToText converts HTML to readable plain text', () => {
      expect(stripHtmlToText('<p>Hello<br/>World &amp; Friends</p>')).toBe(
        'Hello\nWorld & Friends'
      );
    });
  });
});
