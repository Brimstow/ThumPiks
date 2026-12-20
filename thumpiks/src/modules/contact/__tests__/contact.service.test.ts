const mockSendTransactional = jest
  .fn()
  .mockResolvedValue({ success: true, messageId: 'msg-1' });

jest.mock('../../email', () => ({
  EMAIL_ADDRESSES: {
    noreply: 'noreply@notify.thumpiks.com',
    welcome: 'welcome@notify.thumpiks.com',
    support: 'support@notify.thumpiks.com',
    billing: 'billing@notify.thumpiks.com',
    digest: 'noreply@notify.thumpiks.com',
  },
  EmailService: {
    sendTransactional: mockSendTransactional,
  },
}));

jest.mock('../../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ContactService } from '../contact.service';

describe('ContactService email routing', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, ADMIN_EMAIL: 'admin@thumpiks.com' };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const sampleSubmission = {
    id: 'sub-42',
    name: 'Alex',
    email: 'alex@example.com',
    subject: 'Question',
    message: 'Need help with thumbnails',
    status: 'PENDING',
  };

  it('routes auto-response and admin notification through modules/email with idempotency keys', async () => {
    const service = new ContactService({} as any);

    await (service as any).sendAutoResponseEmail(sampleSubmission);
    await (service as any).sendAdminNotificationEmail(sampleSubmission);

    expect(mockSendTransactional).toHaveBeenCalledTimes(2);
    expect(mockSendTransactional).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        from: 'noreply@notify.thumpiks.com',
        to: ['alex@example.com'],
        emailType: 'contact_auto_response',
        idempotencyKey: 'contact-auto/sub-42',
      })
    );
    expect(mockSendTransactional).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        from: 'noreply@notify.thumpiks.com',
        to: ['admin@thumpiks.com'],
        replyTo: 'alex@example.com',
        emailType: 'contact_admin_notification',
        idempotencyKey: 'contact-admin/sub-42',
      })
    );
  });

  it('does not throw when sendTransactional returns failure', async () => {
    mockSendTransactional.mockResolvedValueOnce({
      success: false,
      error: 'transport down',
    });
    const service = new ContactService({} as any);

    await expect(
      (service as any).sendAutoResponseEmail(sampleSubmission)
    ).resolves.toBeUndefined();
  });
});
