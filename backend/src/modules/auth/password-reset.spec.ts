import { AdminSessions } from './admin-sessions.service';
import { ValidationPipe } from '@nestjs/common';
import { PIPES_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Repository } from 'typeorm';
import { NotificationsService } from '../notifications/notifications.service';
import { User, UserRole, UserTier } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ResetPasswordDto } from './dto/reset-password.dto';
import {
  PasswordResetRequester,
  PasswordResetToken,
} from './entities/password-reset-token.entity';

describe('Password reset & change flows', () => {
  const baseUser = (overrides: Partial<User> = {}): User =>
    ({
      id: 'user-1',
      email: 'employer@example.test',
      firstName: 'Jane',
      lastName: 'Doe',
      role: UserRole.EMPLOYER,
      tier: UserTier.FREE,
      passwordHash: '',
      ...overrides,
    }) as User;

  const createHarness = (user: User | null = baseUser()) => {
    const tokens: PasswordResetToken[] = [];
    let tokenSeq = 0;

    const tokenRepo = {
      findOne: jest.fn(({ where }: { where: { userId: string } }) => {
        const active = tokens
          .filter((t) => t.userId === where.userId && t.usedAt === null)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return Promise.resolve(active[0] ?? null);
      }),
      create: jest.fn((data: Partial<PasswordResetToken>) => ({
        id: `token-${++tokenSeq}`,
        createdAt: new Date(),
        attempts: 0,
        usedAt: null,
        ...data,
      })),
      save: jest.fn((token: PasswordResetToken) => {
        tokens.push(token);
        return Promise.resolve(token);
      }),
      update: jest.fn(
        (
          criteria: { id?: string; userId?: string; usedAt?: unknown },
          partial: Partial<PasswordResetToken>,
        ) => {
          let affected = 0;
          for (const t of tokens) {
            const matchId = criteria.id ? t.id === criteria.id : true;
            const matchUser = criteria.userId
              ? t.userId === criteria.userId
              : true;
            const matchUnused =
              criteria.usedAt !== undefined ? t.usedAt === null : true;
            if (matchId && matchUser && matchUnused) {
              Object.assign(t, partial);
              affected += 1;
            }
          }
          return Promise.resolve({ affected });
        },
      ),
    };

    const usersService = {
      findOneByEmail: jest.fn((email: string) =>
        Promise.resolve(
          user && user.email.toLowerCase() === email.trim().toLowerCase()
            ? user
            : null,
        ),
      ),
      findOneById: jest.fn((id: string) =>
        Promise.resolve(user && user.id === id ? user : null),
      ),
      updatePasswordHash: jest.fn((_id: string, hash: string) => {
        if (user) {
          user.passwordHash = hash;
        }
        return Promise.resolve();
      }),
    };

    Object.assign(tokenRepo, {
      manager: {
        transaction: (run: (manager: unknown) => Promise<unknown>) =>
          run({
            findOne: () => Promise.resolve(user),
            getRepository: () => tokenRepo,
          }),
      },
    });

    const notifications = {
      sendPasswordResetCodeEmail: jest
        .fn()
        .mockResolvedValue({ success: true }),
      sendPasswordChangedEmail: jest.fn().mockResolvedValue({ success: true }),
    };

    const auth = new AuthService(
      usersService as unknown as UsersService,
      new JwtService({ secret: 'unit-test-only-signing-secret' }),
      new ConfigService(),
      {} as AdminSessions,
      tokenRepo as unknown as Repository<PasswordResetToken>,
      notifications as unknown as NotificationsService,
    );

    return { auth, tokens, tokenRepo, usersService, notifications, user };
  };

  it('disables public and admin issuance without production mail configuration', async () => {
    const { auth, notifications } = createHarness();
    const settings = new ConfigService({
      NODE_ENV: 'production',
      EMAIL_PROVIDER: 'MOCK',
    });
    Object.assign(auth, { configService: settings });
    expect(auth.passwordResetAvailable()).toBe(false);
    expect(() => auth.startPasswordReset('missing@example.test')).toThrow(
      'Email recovery is temporarily unavailable',
    );
    await expect(auth.adminSendPasswordReset('user-1')).rejects.toMatchObject({
      status: 503,
    });
    expect(notifications.sendPasswordResetCodeEmail).not.toHaveBeenCalled();
  });

  it('returns the same generic response when the email does not exist', async () => {
    const { auth, notifications, tokens } = createHarness(null);

    const result = await auth.requestPasswordReset('missing@example.test');

    expect(result.message).toMatch(/If an account with that email exists/i);
    expect(notifications.sendPasswordResetCodeEmail).not.toHaveBeenCalled();
    expect(tokens).toHaveLength(0);
  });

  it('ignores worker portal accounts on public forgot-password requests', async () => {
    const workerUser = baseUser({ role: UserRole.WORKER });
    const { auth, notifications, tokens } = createHarness(workerUser);

    const result = await auth.requestPasswordReset(workerUser.email);

    expect(result.message).toMatch(/If an account with that email exists/i);
    expect(notifications.sendPasswordResetCodeEmail).not.toHaveBeenCalled();
    expect(tokens).toHaveLength(0);
  });

  it('stores a bcrypt-hashed 6-digit code, emails it, and completes password reset', async () => {
    const user = baseUser({
      passwordHash: await bcrypt.hash('OldPassword123', 10),
    });
    const { auth, notifications, tokens, usersService } = createHarness(user);

    await auth.requestPasswordReset('EMPLOYER@EXAMPLE.TEST');

    expect(notifications.sendPasswordResetCodeEmail).toHaveBeenCalledTimes(1);
    const [sentEmail, sentName, sentCode, ttlMinutes] =
      notifications.sendPasswordResetCodeEmail.mock.calls[0];
    expect(sentEmail).toBe('employer@example.test');
    expect(sentName).toBe('Jane');
    expect(sentCode).toMatch(/^\d{6}$/);
    expect(ttlMinutes).toBe(15);

    expect(tokens).toHaveLength(1);
    expect(tokens[0].codeHash).not.toBe(sentCode);
    expect(await bcrypt.compare(sentCode, tokens[0].codeHash)).toBe(true);
    expect(tokens[0].requestedBy).toBe(PasswordResetRequester.SELF);

    const resetResult = await auth.resetPassword({
      email: 'employer@example.test',
      code: sentCode,
      newPassword: 'NewSecurePassword1!',
    });

    expect(resetResult.message).toMatch(/reset successfully/i);
    expect(usersService.updatePasswordHash).toHaveBeenCalledTimes(1);
    expect(await bcrypt.compare('NewSecurePassword1!', user.passwordHash)).toBe(
      true,
    );
    expect(tokens[0].usedAt).not.toBeNull();
    expect(notifications.sendPasswordChangedEmail).toHaveBeenCalledWith(
      'employer@example.test',
      'Jane',
    );

    // Reusing the same code must fail.
    await expect(
      auth.resetPassword({
        email: 'employer@example.test',
        code: sentCode,
        newPassword: 'AnotherPassword1!',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('suppresses duplicate emails within the 60-second resend cooldown', async () => {
    const { auth, notifications } = createHarness();

    await auth.requestPasswordReset('employer@example.test');
    await auth.requestPasswordReset('employer@example.test');

    expect(notifications.sendPasswordResetCodeEmail).toHaveBeenCalledTimes(1);
  });

  it('revokes the token if email delivery fails', async () => {
    const { auth, notifications, tokens } = createHarness();
    notifications.sendPasswordResetCodeEmail.mockResolvedValueOnce({
      success: false,
      error: 'Email delivery is not configured',
    });

    const res = await auth.requestPasswordReset('employer@example.test');

    expect(res.message).toMatch(/If an account with that email exists/i);
    expect(tokens).toHaveLength(1);
    expect(tokens[0].usedAt).not.toBeNull();
  });

  it('revokes the code when the provider throws', async () => {
    const { auth, notifications, tokens } = createHarness();
    notifications.sendPasswordResetCodeEmail.mockRejectedValueOnce(
      new Error('timeout'),
    );
    await auth.requestPasswordReset('employer@example.test');
    expect(tokens[0].usedAt).not.toBeNull();
  });

  it('locks out a reset code after 5 failed attempts', async () => {
    const { auth, notifications, tokens } = createHarness();
    await auth.requestPasswordReset('employer@example.test');
    const validCode = notifications.sendPasswordResetCodeEmail.mock
      .calls[0][2] as string;
    const wrongCode = validCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i++) {
      await expect(
        auth.resetPassword({
          email: 'employer@example.test',
          code: wrongCode,
          newPassword: 'NewSecurePassword1!',
        }),
      ).rejects.toMatchObject({ status: 400 });
    }

    expect(tokens[0].attempts).toBe(5);
    expect(tokens[0].usedAt).not.toBeNull();

    // Even the previously valid code must now fail.
    await expect(
      auth.resetPassword({
        email: 'employer@example.test',
        code: validCode,
        newPassword: 'NewSecurePassword1!',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('rejects expired reset codes', async () => {
    const { auth, notifications, tokens } = createHarness();
    await auth.requestPasswordReset('employer@example.test');
    const validCode = notifications.sendPasswordResetCodeEmail.mock
      .calls[0][2] as string;

    tokens[0].expiresAt = new Date(Date.now() - 1000);

    await expect(
      auth.resetPassword({
        email: 'employer@example.test',
        code: validCode,
        newPassword: 'NewSecurePassword1!',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('requires valid currentPassword when changing an existing password', async () => {
    const user = baseUser({
      passwordHash: await bcrypt.hash('CurrentPass1!', 10),
    });
    const { auth, notifications } = createHarness(user);

    await expect(
      auth.changePassword(user.id, {
        currentPassword: 'WrongPassword!',
        newPassword: 'UpdatedPassword1!',
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      auth.changePassword(user.id, {
        currentPassword: 'CurrentPass1!',
        newPassword: 'CurrentPass1!',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const res = await auth.changePassword(user.id, {
      currentPassword: 'CurrentPass1!',
      newPassword: 'UpdatedPassword1!',
    });

    expect(res.message).toMatch(/updated successfully/i);
    expect(await bcrypt.compare('UpdatedPassword1!', user.passwordHash)).toBe(
      true,
    );
    expect(notifications.sendPasswordChangedEmail).toHaveBeenCalledTimes(1);
  });

  it('allows social-only accounts without a passwordHash to set an initial password', async () => {
    const socialUser = baseUser({
      passwordHash: null as unknown as string,
      googleId: 'google-123',
    });
    const { auth } = createHarness(socialUser);

    const res = await auth.changePassword(socialUser.id, {
      newPassword: 'FirstPassword123!',
    });

    expect(res.message).toMatch(/updated successfully/i);
    expect(
      await bcrypt.compare('FirstPassword123!', socialUser.passwordHash),
    ).toBe(true);
  });

  it('adminSendPasswordReset reports actual delivery status and rejects worker accounts', async () => {
    const employer = baseUser();
    const { auth, notifications, tokens } = createHarness(employer);
    notifications.sendPasswordResetCodeEmail.mockResolvedValueOnce({
      success: false,
      error: 'Email delivery is not configured',
    });

    const failed = await auth.adminSendPasswordReset(employer.id);
    expect(failed.delivered).toBe(false);
    expect(failed.error).toBe('Email delivery is not configured');
    expect(tokens[0].requestedBy).toBe(PasswordResetRequester.ADMIN);
    expect(tokens[0].usedAt).not.toBeNull();

    const workerHarness = createHarness(baseUser({ role: UserRole.WORKER }));
    await expect(
      workerHarness.auth.adminSendPasswordReset('user-1'),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('validates ResetPasswordDto format at the HTTP boundary', async () => {
    const [pipe] = Reflect.getMetadata(
      PIPES_METADATA,
      Object.getOwnPropertyDescriptor(
        AuthController.prototype,
        'resetPassword',
      )!.value,
    ) as ValidationPipe[];

    await expect(
      pipe.transform(
        {
          email: 'employer@example.test',
          code: '1234',
          newPassword: 'ValidPassword123',
        },
        { type: 'body', metatype: ResetPasswordDto },
      ),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      pipe.transform(
        {
          email: 'employer@example.test',
          code: '123456',
          newPassword: 'short',
        },
        { type: 'body', metatype: ResetPasswordDto },
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
