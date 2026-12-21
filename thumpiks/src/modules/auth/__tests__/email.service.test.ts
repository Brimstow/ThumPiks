// Mock Prisma first (before importing EmailService)
const mockEmailLogCreate = jest.fn();
const mockEmailLogUpdate = jest.fn();
const mockEmailLogUpdateMany = jest.fn();
const mockEmailLogFindFirst = jest.fn();
const mockEmailLogCount = jest.fn();

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    emailLog: {
      create: mockEmailLogCreate,
      update: mockEmailLogUpdate,
      updateMany: mockEmailLogUpdateMany,
      findFirst: mockEmailLogFindFirst,
      count: mockEmailLogCount,
    },
  })),
}));

// Mock Service Factory email transport (resend SDK lives exclusively in src/services/email.service.ts)
const mockTransportSend = jest.fn();
jest.mock('../../../utils/service-factory', () => ({
  getService: jest.fn(() => ({
    send: mockTransportSend,
  })),
}));

import { EmailService, buildDigestIdempotencyKey } from '../../email';

describe('Communications EmailService (modules/email)', () => {
  beforeAll(() => {
    process.env.FRONTEND_URL = 'https://example.com';
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockTransportSend.mockReset();
    mockEmailLogCreate.mockReset().mockResolvedValue({ id: 'log-id-123' });
    mockEmailLogUpdate.mockReset().mockResolvedValue({});
    mockEmailLogUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    mockEmailLogFindFirst.mockReset();
    mockEmailLogCount.mockReset();
  });

  describe('sendPasswordResetEmail', () => {
    it('sends password reset email via getService("email") transport', async () => {
      const email = 'user@example.com';
      const resetToken = 'mock-reset-token-abc123';

      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'email-message-id',
      });

      const result = await EmailService.sendPasswordResetEmail(
        email,
        resetToken
      );

      expect(result).toEqual({ success: true, messageId: 'email-message-id' });
      expect(mockTransportSend).toHaveBeenCalledWith(
        expect.objectContaining({
          from: expect.stringContaining('ThumPiks'),
          to: [email],
          subject: 'Reset Your Password',
          html: expect.stringContaining(resetToken),
        })
      );
    });

    it('includes reset URL in email HTML', async () => {
      const resetToken = 'mock-reset-token';
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'email-message-id',
      });

      await EmailService.sendPasswordResetEmail('user@example.com', resetToken);

      const callArgs = mockTransportSend.mock.calls[0][0];
      expect(callArgs.html).toContain('reset-password?token=' + resetToken);
      expect(callArgs.html).toContain('Reset Password');
    });

    it('returns error without retrying on non-retryable transport failure', async () => {
      mockTransportSend.mockResolvedValue({
        success: false,
        error: 'Resend API error: Invalid API key',
        statusCode: 401,
        retryable: false,
      });

      const result = await EmailService.sendPasswordResetEmail(
        'user@example.com',
        'mock-token'
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid API key');
      expect(mockTransportSend).toHaveBeenCalledTimes(1);
      expect(mockEmailLogUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'failed', retryCount: 0 }),
        })
      );
    });

    it('logs email to database', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'email-id',
      });

      await EmailService.sendPasswordResetEmail(
        'user@example.com',
        'test-token',
        'user-123'
      );

      expect(mockEmailLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          emailType: 'password_reset',
          recipientEmail: 'user@example.com',
          status: 'pending',
          userId: 'user-123',
        }),
      });
    });
  });

  describe('sendWelcomeEmail', () => {
    it('sends welcome email and logs to database', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'welcome-email-id',
      });

      const result = await EmailService.sendWelcomeEmail(
        'newuser@example.com',
        'John Doe',
        'user-456'
      );

      expect(result.success).toBe(true);
      expect(mockEmailLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          emailType: 'welcome',
          recipientEmail: 'newuser@example.com',
          userId: 'user-456',
        }),
      });
    });

    it('handles missing name with default greeting', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'welcome-email-id',
      });

      await EmailService.sendWelcomeEmail('user@example.com', '');
      expect(mockTransportSend.mock.calls[0][0].html).toContain('Hello');
    });

    it('escapes HTML in recipient name and FROM_NAME', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'welcome-xss-id',
      });

      await EmailService.sendWelcomeEmail(
        'user@example.com',
        '<script>alert(1)</script>'
      );
      const html = mockTransportSend.mock.calls[0][0].html as string;
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

      const originalFromName = process.env.FROM_NAME;
      try {
        process.env.FROM_NAME = 'Thum<img src=x>Piks';
        jest.isolateModules(() => {
          const { EmailService: IsolatedEmailService } =
            require('../../email') as { EmailService: typeof EmailService };
          void IsolatedEmailService.sendWelcomeEmail(
            'user@example.com',
            'Alice'
          );
        });
        await new Promise(resolve => setImmediate(resolve));
        const isolatedHtml = mockTransportSend.mock.calls[1][0].html as string;
        expect(isolatedHtml).not.toContain('<img src=x>');
        expect(isolatedHtml).toContain('Thum&lt;img src=x&gt;Piks');
      } finally {
        if (originalFromName === undefined) {
          delete process.env.FROM_NAME;
        } else {
          process.env.FROM_NAME = originalFromName;
        }
      }
    });
  });

  describe('sendVerificationEmail', () => {
    it('sends verification email with FRONTEND_URL link and logs to database', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'verify-email-id',
      });

      const result = await EmailService.sendVerificationEmail(
        'verify@example.com',
        'Jane Smith',
        'verification-token-abc123',
        'user-789'
      );

      expect(result.success).toBe(true);
      expect(mockTransportSend.mock.calls[0][0].html).toContain(
        `${process.env.FRONTEND_URL}/verify-email/verification-token-abc123`
      );
      expect(mockEmailLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          emailType: 'verification',
          recipientEmail: 'verify@example.com',
          userId: 'user-789',
        }),
      });
    });

    it('escapes HTML in recipient name', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'verify-xss-id',
      });

      await EmailService.sendVerificationEmail(
        'verify@example.com',
        '<script>alert(1)</script>',
        'token-123'
      );

      const html = mockTransportSend.mock.calls[0][0].html as string;
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    });
  });

  describe('sendTransactional & buildDigestIdempotencyKey', () => {
    it('forwards idempotencyKey and replyTo through transport', async () => {
      mockTransportSend.mockResolvedValue({
        success: true,
        messageId: 'tx-id-1',
      });

      const key = buildDigestIdempotencyKey(
        'weekly',
        new Date('2026-12-20T00:00:00.000Z'),
        ['b@test.com', 'a@test.com']
      );
      const keySameOrderAgnostic = buildDigestIdempotencyKey(
        'weekly',
        new Date('2026-12-20T00:00:00.000Z'),
        ['a@test.com', 'b@test.com']
      );

      expect(key).toBe(keySameOrderAgnostic);
      expect(key).toMatch(/^weekly-digest\/2026-12-20\/[a-f0-9]{16}$/);
      expect(
        buildDigestIdempotencyKey(
          'daily',
          new Date('2026-12-20T00:00:00.000Z'),
          ['a@test.com', 'b@test.com']
        )
      ).not.toBe(key);

      const emptyResult = await EmailService.sendTransactional({
        to: [],
        subject: 'No-op',
        html: '<p>Empty</p>',
        emailType: 'digest_daily',
      });
      expect(emptyResult.success).toBe(false);

      const result = await EmailService.sendTransactional({
        to: ['admin@test.com'],
        subject: 'Weekly Digest',
        html: '<p>Summary</p>',
        replyTo: 'user@test.com',
        emailType: 'digest_weekly',
        idempotencyKey: key,
      });

      expect(result.success).toBe(true);
      expect(mockTransportSend).toHaveBeenCalledWith(
        expect.objectContaining({
          replyTo: 'user@test.com',
          idempotencyKey: key,
        })
      );
    });

    it('overwrites retry failure state when a thrown error follows a failed return', async () => {
      jest.useFakeTimers();
      try {
        mockTransportSend
          .mockResolvedValueOnce({
            success: false,
            error: 'first-return-error',
            retryable: true,
            statusCode: 503,
          })
          .mockRejectedValue(
            Object.assign(new Error('second-thrown-error'), {
              code: 'ECONNRESET',
            })
          );

        const promise = EmailService.sendTransactional({
          to: 'user@test.com',
          subject: 'Retry Test',
          html: '<p>Test</p>',
          emailType: 'transactional',
        });

        await jest.runAllTimersAsync();
        const result = await promise;

        expect(result).toEqual({
          success: false,
          error: 'second-thrown-error',
        });
        expect(mockEmailLogUpdate).toHaveBeenCalledWith({
          where: { id: 'log-id-123' },
          data: expect.objectContaining({
            status: 'failed',
            errorMessage: 'second-thrown-error',
            errorCode: 'ECONNRESET',
          }),
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('overwrites retry failure state when a failed return follows a thrown error', async () => {
      jest.useFakeTimers();
      try {
        mockTransportSend
          .mockRejectedValueOnce(
            Object.assign(new Error('first-thrown-error'), {
              code: 'ECONNRESET',
            })
          )
          .mockResolvedValueOnce({
            success: false,
            error: 'second-return-error',
            retryable: false,
            statusCode: 400,
          });

        const promise = EmailService.sendTransactional({
          to: 'user@test.com',
          subject: 'Retry Test Reverse',
          html: '<p>Test</p>',
          emailType: 'transactional',
        });

        await jest.runAllTimersAsync();
        const result = await promise;

        expect(result).toEqual({
          success: false,
          error: 'second-return-error',
        });
        expect(mockEmailLogUpdate).toHaveBeenCalledWith({
          where: { id: 'log-id-123' },
          data: expect.objectContaining({
            status: 'failed',
            errorMessage: 'second-return-error',
            errorCode: '400',
            retryCount: 1,
          }),
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('creates a recovery sent EmailLog when pre-send create fails and send succeeds', async () => {
      mockEmailLogCreate
        .mockRejectedValueOnce(new Error('DB temporarily down'))
        .mockResolvedValueOnce({ id: 'recovered-log-id' });
      mockTransportSend.mockResolvedValueOnce({
        success: true,
        messageId: 're_rec_123',
      });

      const result = await EmailService.sendTransactional({
        to: 'user@test.com',
        subject: 'Recovery Test',
        html: '<p>Hello</p>',
        emailType: 'welcome',
        userId: 'user-rec-1',
      });

      expect(result).toEqual({ success: true, messageId: 're_rec_123' });
      expect(mockEmailLogCreate).toHaveBeenCalledTimes(2);
      expect(mockEmailLogCreate).toHaveBeenNthCalledWith(2, {
        data: expect.objectContaining({
          emailType: 'welcome',
          recipientEmail: 'user@test.com',
          status: 'sent',
          providerMessageId: 're_rec_123',
          retryCount: 0,
          userId: 'user-rec-1',
          sentAt: expect.any(Date),
        }),
      });
      expect(mockEmailLogUpdate).not.toHaveBeenCalled();
    });

    it('still returns success when both pre-send and recovery EmailLog creates fail', async () => {
      mockEmailLogCreate.mockRejectedValue(new Error('DB down'));
      mockTransportSend.mockResolvedValueOnce({
        success: true,
        messageId: 're_rec_456',
      });

      const result = await EmailService.sendTransactional({
        to: 'user@test.com',
        subject: 'Recovery Best Effort',
        html: '<p>Hello</p>',
        emailType: 'welcome',
      });

      expect(result).toEqual({ success: true, messageId: 're_rec_456' });
      expect(mockEmailLogCreate).toHaveBeenCalledTimes(2);
      expect(mockEmailLogUpdate).not.toHaveBeenCalled();
    });
  });
});
