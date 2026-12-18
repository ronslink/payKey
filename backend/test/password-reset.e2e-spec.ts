import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource, IsNull } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/modules/auth/auth.service';
import { PasswordResetToken } from '../src/modules/auth/entities/password-reset-token.entity';
import { NotificationsService } from '../src/modules/notifications/notifications.service';
import { User } from '../src/modules/users/entities/user.entity';
import { UsersService } from '../src/modules/users/users.service';
import { generateTestEmail } from './test-utils';

describe('Password recovery on PostgreSQL', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serializes resends and attempts, rolls back failed writes and consumes the code once', async () => {
    const db = app.get(DataSource);
    const auth = app.get(AuthService);
    const users = app.get(UsersService);
    const mail = app.get(NotificationsService);
    const tokens = db.getRepository(PasswordResetToken);
    const accounts = db.getRepository(User);
    const email = generateTestEmail('recovery');
    const sent = jest
      .spyOn(mail, 'sendPasswordResetCodeEmail')
      .mockResolvedValue({ success: true });
    const confirmed = jest
      .spyOn(mail, 'sendPasswordChangedEmail')
      .mockResolvedValue({ success: true });
    const account = await accounts.save(
      accounts.create({ email, firstName: 'Test', lastName: 'Recovery' }),
    );
    const issue = () => auth.requestPasswordReset(email.toUpperCase());
    const submit = (code: string) =>
      auth.resetPassword({ email, code, newPassword: 'UpdatedTestPassword1!' });
    try {
      await Promise.all([issue(), issue(), issue()]);
      expect(sent).toHaveBeenCalledTimes(1);
      expect(
        await tokens.countBy({ userId: account.id, usedAt: IsNull() }),
      ).toBe(1);

      await Promise.all(
        Array.from({ length: 6 }, () =>
          expect(submit('000000')).rejects.toMatchObject({ status: 400 }),
        ),
      );
      const first = await tokens.findOneByOrFail({ userId: account.id });
      expect(first.attempts).toBe(5);
      expect(first.usedAt).not.toBeNull();

      await issue();
      const code = sent.mock.calls[1][2];
      jest
        .spyOn(users, 'updatePasswordHash')
        .mockRejectedValueOnce(new Error('simulated write failure'));
      await expect(submit(code)).rejects.toThrow('simulated write failure');
      const attempts = await Promise.allSettled([submit(code), submit(code)]);
      expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
      expect(confirmed).toHaveBeenCalledTimes(1);

      const api = request(app.getHttpServer());
      const login = await api
        .post('/auth/login')
        .send({ email, password: 'UpdatedTestPassword1!' })
        .expect(201);
      await auth.adminSendPasswordReset(account.id);
      await api
        .post('/auth/change-password')
        .set('Authorization', 'Bearer ' + login.body.access_token)
        .send({
          currentPassword: 'UpdatedTestPassword1!',
          newPassword: 'FinalTestPassword1!',
        })
        .expect(200);
      await expect(submit(sent.mock.calls[2][2])).rejects.toMatchObject({
        status: 400,
      });
    } finally {
      jest.restoreAllMocks();
      await accounts.delete(account.id);
    }
    expect(await tokens.countBy({ userId: account.id })).toBe(0);
  });
});
