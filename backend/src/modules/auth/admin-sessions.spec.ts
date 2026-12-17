import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hashSync } from 'bcrypt';
import { randomBytes } from 'node:crypto';
import { User, UserRole, UserTier } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { AdminSessions, ADMIN_TTL_SECONDS } from './admin-sessions.service';
import { AuthService } from './auth.service';
import { getJwtOptions } from './jwt.config';
import { JwtStrategy } from './jwt.strategy';

const mockCache = new Map<string, string>();
const mockSet = jest.fn((key: string, value: string) => {
  mockCache.set(key, value);
  return Promise.resolve('OK');
});
const mockGet = jest.fn((key: string) => Promise.resolve(mockCache.get(key)));
jest.mock('ioredis', () =>
  jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    disconnect: jest.fn(),
    set: mockSet,
    get: mockGet,
    eval: (_script: string, _: number, key: string, expected: string) => {
      if (mockCache.get(key) === expected) mockCache.delete(key);
      return Promise.resolve(1);
    },
  })),
);

describe('privileged sessions', () => {
  const config = new ConfigService({
    JWT_SECRET: randomBytes(32).toString('hex'),
  });
  const jwt = new JwtService(getJwtOptions(config));
  const password = randomBytes(16).toString('hex');
  let user: User;
  const users = {
    findOneById: jest.fn(() => Promise.resolve(user)),
    findOneByEmail: jest.fn(() => Promise.resolve(user)),
  } as unknown as UsersService;
  const sessions = new AdminSessions(config, users);
  const strategy = new JwtStrategy(config, sessions);
  const auth = new AuthService(users, jwt, config, sessions);
  const login = async () => {
    const result = await auth.loginWithPassword(user.email, password);
    expect(result.user).not.toHaveProperty('passwordHash');
    return jwt.verify(result.access_token);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCache.clear();
    user = Object.assign(new User(), {
      id: 'test-user',
      email: 'test@example.invalid',
      role: UserRole.SUPER_ADMIN,
      tier: UserTier.FREE,
      passwordHash: hashSync(password, 4),
    });
  });
  afterAll(() => sessions.onModuleDestroy());

  it.each([UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.VIEWER])(
    'replaces the previous %s session and revokes on logout',
    async (role) => {
      user.role = role;
      const first = await login();
      expect(first.exp - first.iat).toBe(ADMIN_TTL_SECONDS);
      expect(mockSet).toHaveBeenCalledWith(
        'admin:session:test-user',
        expect.any(String),
        'EX',
        ADMIN_TTL_SECONDS,
      );
      await expect(strategy.validate(first)).resolves.toMatchObject({
        sessionId: first.jti,
      });
      const second = await login();
      expect(first.jti).not.toBe(second.jti);
      await expect(strategy.validate(first)).rejects.toMatchObject({
        status: 401,
      });
      await auth.logoutAdmin(user.id, first.jti);
      await expect(strategy.validate(second)).resolves.toMatchObject({
        sessionId: second.jti,
      });
      await auth.logoutAdmin(user.id, second.jti);
      await expect(strategy.validate(second)).rejects.toMatchObject({
        status: 401,
      });
    },
  );
  it('rejects legacy privileged JWTs, missing sessions and password changes', async () => {
    const token = await login();
    await expect(
      strategy.validate({ ...token, jti: undefined }),
    ).rejects.toMatchObject({ status: 401 });
    user.passwordHash = hashSync(password, 4);
    await expect(strategy.validate(token)).rejects.toMatchObject({
      status: 401,
    });
    const fresh = await login();
    mockCache.clear();
    await expect(strategy.validate(fresh)).rejects.toMatchObject({
      status: 401,
    });
  });
  it('rejects changed privileges and unavailable session storage', async () => {
    const token = await login();
    mockGet.mockRejectedValueOnce(new Error('unavailable'));
    await expect(strategy.validate(token)).rejects.toThrow();
    user.role = UserRole.USER;
    await expect(strategy.validate(token)).rejects.toMatchObject({
      status: 401,
    });
  });
  it('never issues a session for an invalid password', async () => {
    await expect(
      auth.loginWithPassword(user.email, 'invalid'),
    ).rejects.toMatchObject({ status: 401 });
    expect(mockSet).not.toHaveBeenCalled();
  });
  it('leaves ordinary logins independent of the admin store', async () => {
    user.role = UserRole.USER;
    const token = await login();
    expect(token.jti).toBeUndefined();
    expect(token.exp - token.iat).toBe(86400);
    await expect(strategy.validate(token)).resolves.toMatchObject({
      userId: user.id,
    });
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
});
