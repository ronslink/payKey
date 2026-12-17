import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hashSync } from 'bcrypt';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { sign } from 'jsonwebtoken';
import { JwksClient } from 'jwks-rsa';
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
      await expect(
        strategy.validate({ headers: {} }, first),
      ).resolves.toMatchObject({
        sessionId: first.jti,
      });
      const second = await login();
      expect(first.jti).not.toBe(second.jti);
      await expect(
        strategy.validate({ headers: {} }, first),
      ).rejects.toMatchObject({
        status: 401,
      });
      await auth.logoutAdmin(user.id, first.jti);
      await expect(
        strategy.validate({ headers: {} }, second),
      ).resolves.toMatchObject({
        sessionId: second.jti,
      });
      await auth.logoutAdmin(user.id, second.jti);
      await expect(
        strategy.validate({ headers: {} }, second),
      ).rejects.toMatchObject({
        status: 401,
      });
    },
  );
  it('rejects legacy privileged JWTs, missing sessions and password changes', async () => {
    const token = await login();
    await expect(
      strategy.validate({ headers: {} }, { ...token, jti: undefined }),
    ).rejects.toMatchObject({ status: 401 });
    user.passwordHash = hashSync(password, 4);
    await expect(
      strategy.validate({ headers: {} }, token),
    ).rejects.toMatchObject({
      status: 401,
    });
    const fresh = await login();
    mockCache.clear();
    await expect(
      strategy.validate({ headers: {} }, fresh),
    ).rejects.toMatchObject({
      status: 401,
    });
  });
  it('rejects changed privileges and unavailable session storage', async () => {
    const token = await login();
    mockGet.mockRejectedValueOnce(new Error('unavailable'));
    await expect(strategy.validate({ headers: {} }, token)).rejects.toThrow();
    user.role = UserRole.USER;
    await expect(
      strategy.validate({ headers: {} }, token),
    ).rejects.toMatchObject({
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
    await expect(
      strategy.validate({ headers: {} }, token),
    ).resolves.toMatchObject({
      userId: user.id,
    });
    expect(mockSet).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('Cloudflare Access for privileged sessions', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKey = keys.publicKey.export({ format: 'jwk' });
  const accountId = '37da7aa2-382e-4295-8968-a54966e59c0a';
  const email = 'operator@example.invalid';
  const adminEmail = 'application-admin@example.invalid';
  const configValues = {
    JWT_SECRET: randomBytes(32).toString('hex'),
    CF_ACCESS_TEAM: 'example-team',
    CF_ACCESS_AUD: 'b'.repeat(64),
    CF_ACCESS_OPERATORS: accountId + '=' + email,
  };
  const config = new ConfigService(configValues);
  const jwt = new JwtService(getJwtOptions(config));
  const password = randomBytes(18).toString('hex');
  const account = Object.assign(new User(), {
    id: accountId,
    role: UserRole.ADMIN,
    tier: UserTier.FREE,
    email: adminEmail,
    passwordHash: hashSync(password, 4),
  });
  const users = {
    findOneById: () => Promise.resolve(account),
    findOneByEmail: () => Promise.resolve(account),
  } as unknown as UsersService;
  const sessions = new AdminSessions(config, users);
  const auth = new AuthService(users, jwt, config, sessions);
  const strategy = new JwtStrategy(config, sessions);
  const encoded = (changes: Record<string, unknown> = {}, kid = 'key1') =>
    sign(
      {
        iss: 'https://example-team.cloudflareaccess.com',
        aud: [configValues.CF_ACCESS_AUD],
        type: 'app',
        email,
        sub: 'identity-1',
        exp: Math.floor(Date.now() / 1000) + 1800,
        ...changes,
      },
      keys.privateKey,
      { algorithm: 'RS256', keyid: kid },
    );
  beforeEach(() => {
    mockCache.clear();
    jest.clearAllMocks();
    jest
      .spyOn(JwksClient.prototype, 'getKeys')
      .mockResolvedValue([
        { ...publicKey, alg: 'RS256', use: 'sig', kid: 'key1' },
      ]);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => sessions.onModuleDestroy());

  it.each([
    { aud: ['other'] },
    { iss: 'https://other.cloudflareaccess.com' },
    { email: 'other@example.invalid' },
    { type: 'org' },
    { sub: '' },
    { iat: Math.floor(Date.now() / 1000) + 900 },
    { exp: Math.floor(Date.now() / 1000) - 30 },
    { nbf: Math.floor(Date.now() / 1000) + 300 },
  ])('refuses an unsuitable signed Access assertion (%j)', async (changes) => {
    await expect(
      auth.loginWithPassword(adminEmail, password, encoded(changes)),
    ).rejects.toMatchObject({ status: 401 });
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('refuses missing, unsigned, wrong-algorithm and invalid signatures before writing a session', async () => {
    const wrong = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const invalid = sign({ email }, wrong.privateKey, {
      algorithm: 'RS256',
      keyid: 'key1',
    });
    for (const assertion of [
      undefined,
      'bad',
      sign({ email }, password),
      invalid,
    ]) {
      await expect(
        auth.loginWithPassword(adminEmail, password, assertion),
      ).rejects.toMatchObject({ status: 401 });
    }
    expect(mockSet).not.toHaveBeenCalled();
  });

  it('binds each request to the same operator, and still supports logout', async () => {
    const assertion = encoded();
    const req = { headers: { 'cf-access-jwt-assertion': assertion } };
    const payload = jwt.verify(
      (await auth.loginWithPassword(adminEmail, password, assertion))
        .access_token,
    );
    await expect(
      strategy.validate({ headers: {} }, payload),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      strategy.validate(
        {
          headers: {
            'cf-access-jwt-assertion': encoded({ sub: 'identity-2' }),
          },
        },
        payload,
      ),
    ).rejects.toMatchObject({ status: 401 });
    const user = await strategy.validate(req, payload);
    expect(user.userId).toBe(accountId);
    expect(user.accessOperator).toBe('identity-1');
    await auth.logoutAdmin(accountId, payload.jti, user.accessOperator);
    await expect(strategy.validate(req, payload)).rejects.toMatchObject({
      status: 401,
    });
    expect(mockCache.size).toBe(0);
  });

  it('checks Access on the shared HTTP login and Passport logout routes', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: JwtStrategy, useValue: strategy },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    try {
      const http = request(app.getHttpServer());
      const login = () =>
        http.post('/auth/login').send({ email: adminEmail, password });
      const assertion = encoded();
      await login().expect(401);
      const logged = await login()
        .set('Cf-Access-Jwt-Assertion', assertion)
        .expect(201);
      const logout = () =>
        http
          .post('/auth/logout')
          .set('Authorization', 'Bearer ' + logged.body.access_token);
      await logout().expect(401);
      expect(mockCache.size).toBe(1);
      await logout().set('Cf-Access-Jwt-Assertion', assertion).expect(201);
      expect(mockCache.size).toBe(0);
      await logout().set('Cf-Access-Jwt-Assertion', assertion).expect(401);
    } finally {
      await app.close();
    }
  });

  it('refuses unmapped accounts and key lookup errors but leaves customer login independent', async () => {
    const token = encoded({}, 'rotated-key');
    await expect(
      sessions.issue(
        Object.assign(new User(), account, { id: 'unmapped' }),
        token,
      ),
    ).rejects.toMatchObject({ status: 401 });
    jest
      .spyOn(JwksClient.prototype, 'getKeys')
      .mockRejectedValueOnce(new Error('offline'));
    await expect(
      auth.loginWithPassword(adminEmail, password, token),
    ).rejects.toMatchObject({ status: 401 });
    const ordinary = {
      findOneByEmail: () =>
        Promise.resolve({ ...account, role: UserRole.USER }),
    } as unknown as UsersService;
    const customer = new AuthService(ordinary, jwt, config, sessions);
    const payload = jwt.verify(
      (await customer.loginWithPassword(adminEmail, password)).access_token,
    );
    await expect(
      strategy.validate({ headers: {} }, payload),
    ).resolves.toMatchObject({ role: UserRole.USER });
    expect(mockSet).not.toHaveBeenCalled();
  });

  it.each([
    { CF_ACCESS_TEAM: 'bad/path' },
    { CF_ACCESS_AUD: '' },
    { CF_ACCESS_OPERATORS: '' },
    {
      CF_ACCESS_OPERATORS:
        configValues.CF_ACCESS_OPERATORS +
        ',' +
        configValues.CF_ACCESS_OPERATORS,
    },
  ])('rejects partial or ambiguous settings', (overrides) => {
    expect(
      () =>
        new AdminSessions(
          new ConfigService({ ...configValues, ...overrides }),
          users,
        ),
    ).toThrow('Cloudflare Access');
  });
});
