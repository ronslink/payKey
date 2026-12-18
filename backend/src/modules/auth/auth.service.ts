import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Optional,
  Logger,
  ConflictException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AdminSessions,
  ADMIN_TTL_SECONDS,
  isAdminRole,
} from './admin-sessions.service';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { User, UserRole } from '../users/entities/user.entity';
import * as bcrypt from 'bcrypt';
import * as appleSignin from 'apple-signin-auth';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';

import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';
import {
  PasswordResetRequester,
  PasswordResetToken,
} from './entities/password-reset-token.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';

interface JwtPayload {
  email: string;
  sub: string;
  tier: string;
  role: string;
  employerId?: string;
  workerId?: string;
}

import { SocialLoginDto, SocialProvider } from './dto/social-login.dto';

const PASSWORD_RESET_TTL_MINUTES = 15;
const PASSWORD_RESET_COOLDOWN_MS = 60 * 1000;
const PASSWORD_RESET_MAX_ATTEMPTS = 5;
const PASSWORD_RESET_COOLDOWN_MESSAGE =
  'Please wait 60 seconds before requesting another code.';
const PASSWORD_RESET_GENERIC_MESSAGE =
  'If an account with that email exists, we have sent a password reset code.';
const PASSWORD_RESET_INVALID_CODE_MESSAGE =
  'Invalid or expired reset code. Please request a new code.';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private readonly sessions: AdminSessions,
    @Optional()
    @InjectRepository(PasswordResetToken)
    private passwordResetTokenRepo?: Repository<PasswordResetToken>,
    @Optional()
    private notificationsService?: NotificationsService,
  ) {}

  async loginWithPassword(email: string, password: string) {
    const user = await this.usersService.findOneByEmail(email);
    if (
      !user?.passwordHash ||
      !(await bcrypt.compare(password, user.passwordHash))
    ) {
      this.logger.warn('Password login rejected');
      throw new UnauthorizedException('Invalid credentials');
    }
    if (!isAdminRole(user.role)) return this.login(user);
    const id = await this.sessions.issue(user);
    this.logger.log({ event: 'admin_login', userId: user.id });
    return this.login(user, id);
  }

  async logoutAdmin(userId: string, id: string) {
    await this.sessions.revoke(userId, id);
    this.logger.log({ event: 'admin_logout', userId });
    return { success: true };
  }

  private login(user: User, adminSessionId?: string) {
    if (isAdminRole(user.role) && !adminSessionId) {
      throw new UnauthorizedException('Admin password sign-in required');
    }
    const payload: JwtPayload = {
      email: user.email,
      sub: user.id,
      tier: user.tier,
      role: user.role,
      // Include employerId and workerId for WORKER role
      employerId: user.employerId,
      workerId: user.linkedWorkerId, // This comes from the User entity for workers
    };
    return {
      access_token: adminSessionId
        ? this.jwtService.sign(payload, {
            jwtid: adminSessionId,
            expiresIn: ADMIN_TTL_SECONDS,
          })
        : this.jwtService.sign(payload),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        tier: user.tier,
        role: user.role,
        isOnboardingCompleted: user.isOnboardingCompleted,
      },
    };
  }

  async register(createUserDto: CreateUserDto) {
    // Check if user already exists
    const existingUser = await this.usersService.findOneByEmail(
      createUserDto.email,
    );

    if (existingUser) {
      throw new ConflictException('Email already registered');
    }

    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(createUserDto.password, salt);

    const newUser = await this.usersService.create({
      ...createUserDto,
      passwordHash: hashedPassword,
    });

    return this.login(newUser);
  }

  async loginWithSocial(socialLoginDto: SocialLoginDto) {
    const { provider, token, firstName, lastName, photoUrl } = socialLoginDto;

    let socialId: string;
    let verifiedEmail: string | undefined;

    if (provider === SocialProvider.GOOGLE) {
      const googlePayload = await this.verifyGoogleToken(token);
      socialId = googlePayload.sub;
      verifiedEmail = googlePayload.email;
    } else if (provider === SocialProvider.APPLE) {
      const applePayload = await this.verifyAppleToken(token);
      socialId = applePayload.sub;
      verifiedEmail = applePayload.email;

      // Apple can omit email on subsequent sign-ins. Only an identity already
      // linked to this verified subject may sign in without a verified email.
      if (!verifiedEmail) {
        const existingUser = await this.usersService.findOneByAppleId(socialId);
        if (existingUser) return this.login(existingUser);
      } else if (String(applePayload.email_verified) !== 'true') {
        throw new UnauthorizedException(
          'A verified provider email is required',
        );
      }
    } else {
      throw new UnauthorizedException('Unsupported social provider');
    }

    if (!verifiedEmail) {
      throw new UnauthorizedException('A verified provider email is required');
    }

    // Check if user exists or create them
    const user = await this.usersService.createSocialUser({
      email: verifiedEmail,
      firstName,
      lastName,
      photoUrl,
      googleId: provider === SocialProvider.GOOGLE ? socialId : undefined,
      appleId: provider === SocialProvider.APPLE ? socialId : undefined,
    });

    return this.login(user);
  }

  private requirePasswordResetDependencies(): {
    tokenRepo: Repository<PasswordResetToken>;
    notifications: NotificationsService;
  } {
    if (!this.passwordResetTokenRepo || !this.notificationsService) {
      throw new ServiceUnavailableException(
        'Password reset service is not configured',
      );
    }
    return {
      tokenRepo: this.passwordResetTokenRepo,
      notifications: this.notificationsService,
    };
  }

  private getDisplayName(
    user: Pick<User, 'firstName' | 'businessName'>,
  ): string {
    return user.firstName?.trim() || user.businessName?.trim() || 'there';
  }

  passwordResetAvailable(): boolean {
    return (
      this.configService.get<string>('NODE_ENV') !== 'production' ||
      (this.configService.get<string>('EMAIL_PROVIDER') === 'SENDGRID' &&
        !!this.configService.get<string>('SENDGRID_API_KEY')?.trim() &&
        !!this.configService.get<string>('SENDGRID_FROM_EMAIL')?.trim())
    );
  }

  private requirePasswordResetDelivery() {
    if (!this.passwordResetAvailable()) {
      throw new ServiceUnavailableException(
        'Email recovery is temporarily unavailable. Please contact PayDome support.',
      );
    }
  }

  // Respond before the account lookup or mail provider can reveal account existence through timing.
  startPasswordReset(email: string) {
    this.requirePasswordResetDelivery();
    void this.requestPasswordReset(email).catch(() =>
      this.logger.error('Password reset request failed'),
    );
    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  }

  async requestPasswordReset(email: string): Promise<{ message: string }> {
    const { tokenRepo, notifications } =
      this.requirePasswordResetDependencies();
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.usersService.findOneByEmail(normalizedEmail);

    if (!user || user.role === UserRole.WORKER) {
      return { message: PASSWORD_RESET_GENERIC_MESSAGE };
    }

    const { delivered, error } = await this.issueAndSendPasswordResetCode(
      user,
      PasswordResetRequester.SELF,
      tokenRepo,
      notifications,
    );

    if (!delivered && error !== PASSWORD_RESET_COOLDOWN_MESSAGE) {
      this.logger.error(
        `Failed to deliver password reset email for user ${user.id}: ${error ?? 'unknown error'}`,
      );
    }

    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  }

  /**
   * Admin-triggered password reset email for a specific user account.
   * Returns actual delivery status so support operators know if email succeeded.
   */
  async adminSendPasswordReset(userId: string): Promise<{
    email: string;
    delivered: boolean;
    expiresAt: Date;
    error?: string;
  }> {
    this.requirePasswordResetDelivery();
    const { tokenRepo, notifications } =
      this.requirePasswordResetDependencies();
    const user = await this.usersService.findOneById(userId);
    if (!user) {
      throw new NotFoundException(`User ${userId} not found`);
    }
    if (user.role === UserRole.WORKER) {
      throw new BadRequestException(
        'Worker portal accounts sign in with a phone number and PIN rather than an email password.',
      );
    }

    const result = await this.issueAndSendPasswordResetCode(
      user,
      PasswordResetRequester.ADMIN,
      tokenRepo,
      notifications,
    );

    return {
      email: user.email,
      delivered: result.delivered,
      expiresAt: result.expiresAt,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  private async issueAndSendPasswordResetCode(
    user: User,
    requestedBy: PasswordResetRequester,
    tokenRepo: Repository<PasswordResetToken>,
    notifications: NotificationsService,
  ): Promise<{ delivered: boolean; expiresAt: Date; error?: string }> {
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000,
    );

    const code = crypto.randomInt(100000, 1000000).toString();
    const codeHash = await bcrypt.hash(code, 10);

    // Every credential mutation locks the same user first. Never hold the lock during email I/O.
    const savedToken = await tokenRepo.manager.transaction(async (manager) => {
      const current = await manager.findOne(User, {
        where: { id: user.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !current ||
        current.email !== user.email ||
        current.role === UserRole.WORKER
      ) {
        throw new BadRequestException('Account unavailable');
      }
      const tokens = manager.getRepository(PasswordResetToken);
      const latest = await tokens.findOne({
        where: { userId: user.id, usedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      if (
        latest &&
        Date.now() - latest.createdAt.getTime() < PASSWORD_RESET_COOLDOWN_MS
      ) {
        return null;
      }
      await tokens.update(
        { userId: user.id, usedAt: IsNull() },
        { usedAt: now },
      );
      return tokens.save(
        tokens.create({
          userId: user.id,
          codeHash,
          expiresAt,
          usedAt: null,
          attempts: 0,
          requestedBy,
        }),
      );
    });
    if (!savedToken) {
      return {
        delivered: false,
        expiresAt,
        error: PASSWORD_RESET_COOLDOWN_MESSAGE,
      };
    }

    const emailResult = await notifications
      .sendPasswordResetCodeEmail(
        user.email,
        this.getDisplayName(user),
        code,
        PASSWORD_RESET_TTL_MINUTES,
      )
      .catch(() => ({ success: false, error: 'Email delivery failed' }));

    if (!emailResult.success) {
      // Do not leave an undelivered code active.
      await tokenRepo.update({ id: savedToken.id }, { usedAt: new Date() });
    }

    return {
      delivered: emailResult.success,
      expiresAt,
      error: emailResult.error,
    };
  }

  /**
   * Verify a 6-digit password reset code and set a new password.
   */
  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const { tokenRepo, notifications } =
      this.requirePasswordResetDependencies();
    const normalizedEmail = dto.email.trim().toLowerCase();
    const normalizedCode = dto.code.trim();

    const user = await this.usersService.findOneByEmail(normalizedEmail);
    if (!user || user.role === UserRole.WORKER) {
      throw new BadRequestException(PASSWORD_RESET_INVALID_CODE_MESSAGE);
    }

    const accepted = await tokenRepo.manager.transaction(async (manager) => {
      const current = await manager.findOne(User, {
        where: { id: user.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !current ||
        current.email !== user.email ||
        current.role === UserRole.WORKER
      )
        return false;
      const tokens = manager.getRepository(PasswordResetToken);
      const token = await tokens.findOne({
        where: { userId: user.id, usedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });

      const now = new Date();
      if (!token) {
        return false;
      }

      if (
        token.expiresAt.getTime() <= now.getTime() ||
        token.attempts >= PASSWORD_RESET_MAX_ATTEMPTS
      ) {
        await tokens.update(
          { id: token.id, usedAt: IsNull() },
          { usedAt: now },
        );
        return false;
      }

      const codeMatches = await bcrypt.compare(normalizedCode, token.codeHash);
      if (!codeMatches) {
        const nextAttempts = token.attempts + 1;
        await tokens.update(
          { id: token.id },
          {
            attempts: nextAttempts,
            ...(nextAttempts >= PASSWORD_RESET_MAX_ATTEMPTS
              ? { usedAt: now }
              : {}),
          },
        );
        return false;
      }

      // Atomically consume this token so concurrent replay requests cannot both succeed.
      const claimed = await tokens.update(
        { id: token.id, usedAt: IsNull() },
        { usedAt: now },
      );
      if (claimed.affected !== 1) {
        return false;
      }

      const passwordHash = await bcrypt.hash(dto.newPassword, 10);
      await this.usersService.updatePasswordHash(
        user.id,
        passwordHash,
        manager,
      );

      // Ensure no other active codes remain for this account.
      await tokens.update(
        { userId: user.id, usedAt: IsNull() },
        { usedAt: now },
      );

      return true;
    });
    // Throw outside the transaction so failed attempts and expiration are persisted.
    if (!accepted)
      throw new BadRequestException(PASSWORD_RESET_INVALID_CODE_MESSAGE);

    // Fire-and-forget confirmation email; never fail the completed reset.
    notifications
      .sendPasswordChangedEmail(user.email, this.getDisplayName(user))
      .catch((err) =>
        this.logger.warn(
          `Password changed confirmation email failed for user ${user.id}: ${err instanceof Error ? err.message : 'unknown error'}`,
        ),
      );

    return {
      message:
        'Password has been reset successfully. You can now sign in with your new password.',
    };
  }

  /**
   * Authenticated password change (or first-time password creation for social-only accounts).
   */
  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
  ): Promise<{ message: string }> {
    const user = await this.usersService.findOneById(userId);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.role === UserRole.WORKER) {
      throw new BadRequestException(
        'Worker portal accounts use a PIN instead of a password.',
      );
    }

    if (user.passwordHash) {
      if (!dto.currentPassword) {
        throw new BadRequestException('Current password is required');
      }
      const matchesCurrent = await bcrypt.compare(
        dto.currentPassword,
        user.passwordHash,
      );
      if (!matchesCurrent) {
        throw new BadRequestException('Current password is incorrect');
      }
      if (dto.newPassword === dto.currentPassword) {
        throw new BadRequestException(
          'New password must be different from your current password',
        );
      }
    }

    const { tokenRepo } = this.requirePasswordResetDependencies();
    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    await tokenRepo.manager.transaction(async (manager) => {
      const current = await manager.findOne(User, {
        where: { id: user.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !current ||
        current.role === UserRole.WORKER ||
        current.passwordHash !== user.passwordHash
      ) {
        throw new BadRequestException('Account changed. Please sign in again.');
      }
      await this.usersService.updatePasswordHash(
        user.id,
        passwordHash,
        manager,
      );
      await manager
        .getRepository(PasswordResetToken)
        .update({ userId: user.id, usedAt: IsNull() }, { usedAt: new Date() });
    });

    if (this.notificationsService) {
      this.notificationsService
        .sendPasswordChangedEmail(user.email, this.getDisplayName(user))
        .catch((err) =>
          this.logger.warn(
            `Password changed confirmation email failed for user ${user.id}: ${err instanceof Error ? err.message : 'unknown error'}`,
          ),
        );
    }

    return { message: 'Password updated successfully.' };
  }

  private async verifyAppleToken(idToken: string) {
    const appleKeyId = this.configService.get<string>('APPLE_KEY_ID');
    const appleTeamId = this.configService.get<string>('APPLE_TEAM_ID');
    const appleBundleId = this.configService.get<string>('APPLE_BUNDLE_ID');
    const appleKeyPath = this.configService.get<string>('APPLE_KEY_PATH');
    const applePrivateKeyEnv =
      this.configService.get<string>('APPLE_PRIVATE_KEY');

    if (
      !appleKeyId ||
      !appleTeamId ||
      !appleBundleId ||
      (!appleKeyPath && !applePrivateKeyEnv)
    ) {
      throw new ServiceUnavailableException('Apple sign-in is not configured');
    }

    try {
      if (applePrivateKeyEnv) {
        console.debug('Apple Sign-in: Using private key from environment');
      } else if (appleKeyPath) {
        console.debug(
          'Apple Sign-in: Using private key from file:',
          appleKeyPath,
        );
      }

      const tokenPayload = await appleSignin.verifyIdToken(idToken, {
        audience: appleBundleId,
        ignoreExpiration: false,
      });

      if (!tokenPayload.sub) {
        throw new UnauthorizedException('Invalid Apple identity token');
      }
      return tokenPayload;
    } catch {
      throw new UnauthorizedException('Invalid Apple identity token');
    }
  }

  private async verifyGoogleToken(idToken: string) {
    // Build the list of accepted audience values.
    // GOOGLE_CLIENT_ID      = iOS OAuth client (104336380998-...)
    // GOOGLE_WEB_CLIENT_ID  = Android / Web OAuth client (126777889122-...) — canonical going forward
    // Both are kept so tokens from either platform are accepted.
    const iosClientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    const webClientId = this.configService.get<string>('GOOGLE_WEB_CLIENT_ID');

    const allowedAudiences = [iosClientId, webClientId]
      .map((audience) => audience?.trim())
      .filter((audience): audience is string => Boolean(audience));

    if (allowedAudiences.length === 0) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }

    // Use a client with no audience restriction — we'll validate the audience ourselves
    // so we can accept tokens issued against either OAuth client ID.
    const client = new OAuth2Client();

    try {
      const ticket = await client.verifyIdToken({
        idToken,
        audience: allowedAudiences,
      });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.email || payload.email_verified !== true) {
        throw new UnauthorizedException('A verified Google email is required');
      }
      console.debug(
        `Google token verified. Audience: ${payload.aud}, Platform client matched.`,
      );
      return payload;
    } catch {
      throw new UnauthorizedException('Invalid Google identity token');
    }
  }
}
