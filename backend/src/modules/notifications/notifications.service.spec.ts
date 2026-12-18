import { of, throwError } from 'rxjs';
import { ConfigService } from '@nestjs/config';
import {
  NotificationType,
  NotificationsService,
} from './notifications.service';

describe('production notification delivery', () => {
  it.each([
    NotificationType.SMS,
    NotificationType.EMAIL,
    NotificationType.PUSH,
  ])('does not report unconfigured %s as sent', async (type) => {
    const service = new NotificationsService(
      new ConfigService({ NODE_ENV: 'production' }),
      {} as never,
    );
    const result = await service.sendNotification({
      type,
      recipientPhone: '254700000000',
      recipientEmail: 'user@example.test',
      recipientToken: 'device-token',
      subject: 'Test',
      message: 'Test',
    });
    expect(result.success).toBe(false);
    expect(result.messageId).toBeUndefined();
  });
});

describe('Resend password delivery', () => {
  const config = {
    NODE_ENV: 'production',
    EMAIL_PROVIDER: 'MOCK',
    PASSWORD_EMAIL_PROVIDER: 'RESEND',
    RESEND_API_KEY: 're_test_only',
    RESEND_FROM_EMAIL: 'noreply@paydome.co',
  };

  function setup(overrides: Partial<typeof config> = {}) {
    const post = jest
      .fn()
      .mockReturnValue(of({ status: 200, data: { id: 'accepted' } }));
    const service = new NotificationsService(
      new ConfigService({ ...config, ...overrides }),
      { post } as never,
    );
    return { post, service };
  }

  it('sends HTML and text reset codes and plain confirmations without enabling other mail', async () => {
    const { post, service } = setup();
    expect(service.isPasswordEmailConfigured()).toBe(true);
    const email = 'user@example.test';
    const sent = await service.sendPasswordResetCodeEmail(
      email,
      '<Test>',
      '123456',
      15,
    );
    expect(sent.success).toBe(true);
    expect(post).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        from: 'PayDome <noreply@paydome.co>',
        to: [email],
        text: expect.stringContaining('123456'),
        html: expect.stringContaining('&lt;Test&gt;'),
      }),
      expect.objectContaining({
        maxRedirects: 0,
        headers: { Authorization: 'Bearer re_test_only' },
      }),
    );
    await service.sendPasswordChangedEmail(email, 'Test');
    expect(post.mock.calls[1][1]).not.toHaveProperty('html');
    expect(post.mock.calls[1][1].text).not.toContain('123456');
    await service.sendPayrollReminderNotification(email, 'Test', 1, new Date());
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each([
    { RESEND_API_KEY: '' },
    { RESEND_FROM_EMAIL: 'wrong@example.test' },
    { PASSWORD_EMAIL_PROVIDER: 'UNKNOWN' },
  ])('rejects invalid configuration before issuing mail', async (overrides) => {
    const { post, service } = setup(overrides);
    expect(service.isPasswordEmailConfigured()).toBe(false);
    expect(
      (await service.sendPasswordChangedEmail('user@example.test', 'Test'))
        .success,
    ).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('fails closed on missing delivery IDs or provider errors and keeps secrets out of errors', async () => {
    const { post, service } = setup();
    post.mockReturnValueOnce(of({ status: 200, data: {} }));
    post.mockReturnValueOnce(
      throwError(() => new Error('Bearer re_test_only 123456')),
    );
    for (let i = 0; i < 2; i++) {
      const result = await service.sendPasswordResetCodeEmail(
        'user@example.test',
        'Test',
        '123456',
        15,
      );
      expect(result).toEqual({
        success: false,
        error: 'Password email delivery failed',
      });
    }
  });
});
