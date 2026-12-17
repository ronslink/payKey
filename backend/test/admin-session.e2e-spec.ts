import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hashSync } from 'bcrypt';
import { randomBytes, randomUUID } from 'node:crypto';
import { AdminSessions } from '../src/modules/auth/admin-sessions.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { getJwtOptions } from '../src/modules/auth/jwt.config';
import { JwtStrategy } from '../src/modules/auth/jwt.strategy';
import {
  User,
  UserRole,
  UserTier,
} from '../src/modules/users/entities/user.entity';
import { UsersService } from '../src/modules/users/users.service';

describe('admin sign-in across two backend processes', () => {
  it('uses the same isolated Redis session, replaces it and revokes it atomically', async () => {
    const config = new ConfigService({
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: process.env.REDIS_PORT || '6379',
      JWT_SECRET: randomBytes(32).toString('hex'),
    });
    const pass = randomBytes(24).toString('hex');
    const account = Object.assign(new User(), {
      id: randomUUID(),
      role: UserRole.SUPER_ADMIN,
      tier: UserTier.FREE,
      email: 'admin@example.invalid',
      passwordHash: hashSync(pass, 4),
    });
    const users = {
      findOneById: () => Promise.resolve(account),
      findOneByEmail: () => Promise.resolve(account),
    } as unknown as UsersService;
    const issuer = new AdminSessions(config, users);
    const verifier = new AdminSessions(config, users);
    const jwt = new JwtService(getJwtOptions(config));
    const auth = new AuthService(users, jwt, config, issuer);
    const strategy = new JwtStrategy(config, verifier);
    const login = async () =>
      jwt.verify(
        (await auth.loginWithPassword(account.email, pass)).access_token,
      );
    try {
      const first = await login();
      await expect(
        strategy.validate({ headers: {} }, first),
      ).resolves.toMatchObject({
        userId: account.id,
      });
      const next = await login();
      await expect(
        strategy.validate({ headers: {} }, first),
      ).rejects.toMatchObject({
        status: 401,
      });
      await auth.logoutAdmin(account.id, first.jti);
      await expect(
        strategy.validate({ headers: {} }, next),
      ).resolves.toMatchObject({
        userId: account.id,
      });
      await auth.logoutAdmin(account.id, next.jti);
      await expect(
        strategy.validate({ headers: {} }, next),
      ).rejects.toMatchObject({
        status: 401,
      });
    } finally {
      issuer.onModuleDestroy();
      verifier.onModuleDestroy();
    }
  });
});
