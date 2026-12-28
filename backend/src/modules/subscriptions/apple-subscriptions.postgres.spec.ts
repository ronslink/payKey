import { randomUUID } from 'node:crypto';
import {
  ExecutionContext,
  INestApplication,
  BadRequestException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AppleSubscriptionsController } from './apple-subscriptions.controller';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { AppleVerifier, AppleStatus } from './apple-verifier';
import { AppleSubscriptionsService } from './apple-subscriptions.service';
import { AppleSubscriptionState } from './entities/apple-subscription.entity';
import {
  Subscription,
  SubscriptionStatus,
  SubscriptionTier,
} from './entities/subscription.entity';
import {
  SubscriptionPayment,
  PaymentStatus,
} from './entities/subscription-payment.entity';
import { StripeService } from '../payments/stripe.service';
import { User, UserTier } from '../users/entities/user.entity';
import { AddAppleSubscriptions1785000000000 } from '../../migrations/1785000000000-AddAppleSubscriptions';

// This suite operates only in a unique schema in an opt-in, local test database.
// APPLE_TEST_PG_SOCKET=/path/to/local/socket APPLE_TEST_PG_PORT=5432
const socket = process.env.APPLE_TEST_PG_SOCKET;
const ci =
  process.env.GITHUB_ACTIONS === 'true' &&
  process.env.DB_NAME === 'paykey_test' &&
  process.env.DB_HOST === 'localhost' &&
  !process.env.DATABASE_URL;
const withPostgres = socket?.startsWith('/') || ci ? describe : describe.skip;
withPostgres('Apple subscription lifecycle in PostgreSQL', () => {
  const schema = 'apple_' + randomUUID().replaceAll('-', '');
  const db = new DataSource({
    type: 'postgres',
    host: ci ? '127.0.0.1' : socket,
    port: Number(
      (ci ? process.env.DB_PORT : process.env.APPLE_TEST_PG_PORT) || 5432,
    ),
    database: ci ? 'paykey_test' : 'postgres',
    username: ci ? process.env.DB_USERNAME : 'postgres',
    password: ci ? process.env.DB_PASSWORD : undefined,
    schema,
    entities: [User, Subscription, SubscriptionPayment, AppleSubscriptionState],
  });
  const verifier = {
    isConfigured: jest.fn(() => true),
    verifyTransaction: jest.fn(),
    verifyNotification: jest.fn(),
    refresh: jest.fn(),
  };
  const stripe = { assertNoPayableSubscriptionCheckout: jest.fn() };
  const makeService = (testers = '') =>
    new AppleSubscriptionsService(
      db,
      verifier as unknown as AppleVerifier,
      stripe as unknown as StripeService,
      new ConfigService({ APPLE_IAP_SANDBOX_USER_IDS: testers }),
    );
  const service = makeService();
  let app: INestApplication;
  let owner: User;
  let status: AppleStatus;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AppleSubscriptionsController],
      providers: [{ provide: AppleSubscriptionsService, useValue: service }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest<{
            headers: { authorization?: string };
            user?: { userId: string };
          }>();
          if (req.headers.authorization !== 'Bearer test-session') return false;
          req.user = { userId: owner.id };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await db.initialize();
    await db.query('CREATE SCHEMA "' + schema + '"');
    await db.synchronize();
    // Exercise rollback and re-application against actual PostgreSQL before
    // using the resulting schema in all the entitlement tests below.
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SET search_path TO "' + schema + '", public');
      const migration = new AddAppleSubscriptions1785000000000();
      await migration.down(runner);
      await migration.up(runner);
    } finally {
      await runner.query('RESET search_path');
      await runner.release();
    }
  });
  afterAll(async () => {
    await app?.close();
    if (!db.isInitialized) return;
    await db.query('DROP SCHEMA "' + schema + '" CASCADE');
    await db.destroy();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    stripe.assertNoPayableSubscriptionCheckout.mockResolvedValue(undefined);
    owner = await db.manager.save(
      User,
      db.manager.create(User, { email: randomUUID() + '@example.invalid' }),
    );
    const { accountToken } = await service.catalog(owner.id);
    status = {
      accountToken,
      environment: 'Production',
      originalTransactionId: randomUUID(),
      transactionId: randomUUID(),
      productId: 'Core',
      active: true,
      revoked: false,
      purchasedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600000),
      signedAt: new Date(),
      autoRenew: true,
    };
    verifier.verifyTransaction.mockResolvedValue(status);
    verifier.verifyNotification.mockResolvedValue(status);
  });
  const tier = async () =>
    (await db.manager.findOneByOrFail(User, { id: owner.id })).tier;
  const row = () =>
    db.manager.findOneByOrFail(Subscription, { userId: owner.id });

  it('authenticates catalog and purchase requests and rejects client-selected entitlement fields', async () => {
    const client = request(app.getHttpServer());
    await client.get('/subscriptions/apple/catalog').expect(403);
    await client
      .post('/subscriptions/apple/verify')
      .send({ signedTransaction: 'transaction' })
      .expect(403);
    const catalog = await client
      .get('/subscriptions/apple/catalog')
      .set('Authorization', 'Bearer test-session')
      .expect(200);
    expect(catalog.body.accountToken).toBe(status.accountToken);
    await client
      .post('/subscriptions/apple/verify')
      .set('Authorization', 'Bearer test-session')
      .send({
        signedTransaction: 'transaction',
        userId: randomUUID(),
        tier: 'PLATINUM',
      })
      .expect(400);
    expect(verifier.verifyTransaction).not.toHaveBeenCalled();
    await client
      .post('/subscriptions/apple/verify')
      .set('Authorization', 'Bearer test-session')
      .send({ signedTransaction: 'transaction' })
      .expect(200, {
        accepted: true,
        active: true,
        productId: 'Core',
        tier: 'BASIC',
      });
  });

  it('rejects invalid notifications and acknowledges verified server deliveries without a customer session', async () => {
    const client = request(app.getHttpServer());
    await client
      .post('/subscriptions/apple/notifications')
      .send({ signedPayload: '' })
      .expect(400);
    verifier.verifyNotification.mockRejectedValueOnce(
      new BadRequestException(),
    );
    await client
      .post('/subscriptions/apple/notifications')
      .send({ signedPayload: 'invalid' })
      .expect(400);
    expect(await tier()).toBe(UserTier.FREE);
    await client
      .post('/subscriptions/apple/notifications')
      .send({ signedPayload: 'v2' })
      .expect(200, { received: true });
    expect(await tier()).toBe(UserTier.BASIC);
  });

  it('binds duplicate client and notification deliveries once and restores the same account', async () => {
    const catalog = await service.catalog(owner.id);
    expect(catalog.products).toHaveLength(6);
    expect(catalog.accountToken).not.toEqual(owner.id);
    expect(catalog.canPurchase).toBe(true);
    await Promise.all([
      service.verify(owner.id, 'transaction'),
      service.notify('v2'),
      service.verify(owner.id, 'restore'),
    ]);
    expect(await db.manager.countBy(Subscription, { userId: owner.id })).toBe(
      1,
    );
    expect(
      await db.manager.countBy(AppleSubscriptionState, { userId: owner.id }),
    ).toBe(1);
    expect(await tier()).toBe(UserTier.BASIC);
    expect(await row()).toMatchObject({
      nextBillingDate: null,
      status: SubscriptionStatus.ACTIVE,
      billingPeriod: 'monthly',
    });
    expect(await service.catalog(owner.id)).toMatchObject({
      hasAppleSubscription: true,
      canPurchase: false,
    });
    await expect(service.verify(randomUUID(), 'stolen')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('upgrades, honors renewal cancellation until expiry and rejects stale reactivation after a refund', async () => {
    await service.verify(owner.id, 'purchase');
    const upgrade = {
      ...status,
      productId: 'paydome.gold.annual',
      autoRenew: false,
      signedAt: new Date(Date.now() + 1000),
    };
    verifier.verifyNotification.mockResolvedValue(upgrade);
    await service.notify('upgrade');
    expect(await tier()).toBe(UserTier.GOLD);
    expect(await row()).toMatchObject({
      billingPeriod: 'yearly',
      autoRenewal: false,
    });
    verifier.verifyNotification.mockResolvedValue({
      ...upgrade,
      revoked: true,
      signedAt: new Date(Date.now() + 2000),
    });
    await service.notify('refund');
    await service.verify(owner.id, 'older-transaction');
    expect(await tier()).toBe(UserTier.FREE);
    expect(await row()).toMatchObject({
      appleContractId: null,
      status: SubscriptionStatus.EXPIRED,
    });
  });

  it('refuses another account, missing account tokens, unknown identifiers and non-test sandbox accounts', async () => {
    await expect(
      service.verify(randomUUID(), 'mismatch'),
    ).rejects.toMatchObject({ status: 403 });
    verifier.verifyTransaction.mockResolvedValue({
      ...status,
      accountToken: null,
    });
    await expect(service.verify(owner.id, 'missing')).rejects.toMatchObject({
      status: 403,
    });
    verifier.verifyTransaction.mockResolvedValue({
      ...status,
      productId: 'core',
    });
    await expect(service.verify(owner.id, 'wrong-case')).rejects.toMatchObject({
      status: 400,
    });
    verifier.verifyTransaction.mockResolvedValue({
      ...status,
      environment: 'Sandbox',
    });
    await expect(service.verify(owner.id, 'sandbox')).rejects.toMatchObject({
      status: 403,
    });
    expect(await tier()).toBe(UserTier.FREE);
    await makeService(owner.id).verify(owner.id, 'sandbox');
    expect(await tier()).toBe(UserTier.BASIC);
  });

  it('prevents a web payment or a pending mobile payment from being overwritten', async () => {
    const plan = await db.manager.save(
      Subscription,
      db.manager.create(Subscription, {
        userId: owner.id,
        tier: SubscriptionTier.GOLD,
      }),
    );
    expect((await service.catalog(owner.id)).canPurchase).toBe(false);
    await expect(service.verify(owner.id, 'paid')).rejects.toMatchObject({
      status: 409,
    });
    await db.manager.update(Subscription, plan.id, {
      status: SubscriptionStatus.EXPIRED,
    });
    await db.manager.save(SubscriptionPayment, {
      userId: owner.id,
      subscriptionId: plan.id,
      status: PaymentStatus.PENDING,
      paymentProvider: 'INTASEND',
      paymentMethod: 'mpesa',
      billingPeriod: 'monthly',
      amount: 12,
      periodStart: new Date(),
      periodEnd: status.expiresAt,
      dueDate: status.expiresAt,
    });
    await expect(service.verify(owner.id, 'pending')).rejects.toMatchObject({
      status: 409,
    });
    expect(
      await db.manager.countBy(AppleSubscriptionState, { userId: owner.id }),
    ).toBe(0);
  });

  it('leaves billing with Apple during a retry and clears cancelled provider references', async () => {
    await db.manager.save(Subscription, {
      userId: owner.id,
      stripeSubscriptionId: 'old-card',
      status: SubscriptionStatus.CANCELLED,
      tier: SubscriptionTier.BASIC,
    });
    await db.manager.save(Subscription, {
      userId: owner.id,
      status: SubscriptionStatus.ACTIVE,
      tier: SubscriptionTier.FREE,
    });
    await service.verify(owner.id, 'purchase');
    expect(
      await db.manager.countBy(Subscription, {
        userId: owner.id,
        stripeSubscriptionId: 'old-card',
      }),
    ).toBe(0);
    verifier.verifyNotification.mockResolvedValue({
      ...status,
      active: false,
      billingRetry: true,
      signedAt: new Date(Date.now() + 1),
    });
    await service.notify('retry');
    expect(await tier()).toBe(UserTier.FREE);
    expect((await service.catalog(owner.id)).canPurchase).toBe(false);
    verifier.verifyNotification.mockResolvedValue({
      ...status,
      active: false,
      signedAt: new Date(Date.now() + 2),
    });
    await service.notify('expired');
    expect((await service.catalog(owner.id)).canPurchase).toBe(true);
  });

  it('expires locally on a missed renewal, then recovers after a successful retry', async () => {
    await service.verify(owner.id, 'active');
    const past = new Date(Date.now() - 10000);
    await db.manager.update(
      Subscription,
      { userId: owner.id },
      { endDate: past },
    );
    await db.manager.update(
      AppleSubscriptionState,
      { userId: owner.id },
      { expiresAt: past, checkAfter: past },
    );
    verifier.refresh.mockRejectedValueOnce(new Error('offline'));
    await service.reconcileDue();
    expect(await tier()).toBe(UserTier.FREE);
    expect((await service.catalog(owner.id)).canPurchase).toBe(false);
    await db.manager.update(
      AppleSubscriptionState,
      { userId: owner.id },
      { checkAfter: past },
    );
    verifier.refresh.mockResolvedValueOnce({ ...status, signedAt: new Date() });
    await service.reconcileDue();
    expect(await tier()).toBe(UserTier.BASIC);
  });
});
