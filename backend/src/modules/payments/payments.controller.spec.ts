import { PaymentsController } from './payments.controller';
import { Subscription } from '../subscriptions/entities/subscription.entity';
import {
  SubscriptionPayment,
  PaymentStatus,
} from '../subscriptions/entities/subscription-payment.entity';
import {
  Transaction,
  TransactionStatus,
  TransactionType,
} from './entities/transaction.entity';

describe('production webhook enforcement', () => {
  const previous = { ...process.env };
  const makeController = () => {
    const manager = {
      find: jest
        .fn()
        .mockResolvedValue([
          { status: TransactionStatus.SUCCESS, providerRef: 'provider-id' },
        ]),
      save: jest.fn(),
      update: jest.fn(),
      increment: jest.fn(),
      decrement: jest.fn(),
      query: jest.fn(),
      findOne: jest.fn(),
      findOneBy: jest.fn(),
    };
    const transaction = jest.fn((callback) => callback(manager));
    const verifyWebhookSignature = jest.fn(
      (signature) => signature === 'verified-signature',
    );
    const findSubscriptionTransactions = jest.fn().mockResolvedValue([]);
    const getPaymentStatus = jest.fn();
    const controller = new PaymentsController(
      { transaction } as never,
      { find: findSubscriptionTransactions } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { findOne: jest.fn().mockResolvedValue(null) } as never,
      { verifyWebhookSignature, getPaymentStatus } as never,
      {} as never,
      {} as never,
    );
    return {
      controller,
      manager,
      transaction,
      verifyWebhookSignature,
      findSubscriptionTransactions,
      getPaymentStatus,
    };
  };
  const req = { headers: {}, rawBody: Buffer.from('{}') } as never;

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    delete process.env.INTASEND_IS_LIVE;
  });
  afterEach(() => {
    process.env = { ...previous };
  });

  it.each(['INTASEND_SIMULATE', 'INTASEND_DISABLE_SIG_CHECK'])(
    'does not let %s bypass production verification',
    async (flag) => {
      process.env[flag] = 'true';
      const { controller, transaction } = makeController();
      await expect(
        controller.handleIntaSendWebhook(req, '', {
          invoice_id: 'INV_SIM_1',
          host: 'localhost',
          state: 'COMPLETE',
        }),
      ).rejects.toThrow('Invalid signature');
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('also rejects bypasses for live credentials outside NODE_ENV=production', async () => {
    process.env.NODE_ENV = 'development';
    process.env.INTASEND_IS_LIVE = 'true';
    process.env.INTASEND_DISABLE_SIG_CHECK = 'true';
    const { controller, transaction } = makeController();
    await expect(
      controller.handleIntaSendWebhook(req, '', {
        invoice_id: 'INV_SIM_1',
        host: 'localhost',
      }),
    ).rejects.toThrow('Invalid signature');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('acknowledges verified retries without repeating settlement', async () => {
    const { controller, manager } = makeController();
    const body = { invoice_id: 'provider-id', state: 'COMPLETE' };
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        controller.handleIntaSendWebhook(req, 'verified-signature', body),
      ).resolves.toEqual({ status: 'ignored', reason: 'Already finalized' });
    }
    expect(manager.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
    );
    expect(manager.save).not.toHaveBeenCalled();
    expect(manager.update).not.toHaveBeenCalled();
  });

  it('credits pending → clearing → paid once across differently shaped retries', async () => {
    const { controller, manager, getPaymentStatus } = makeController();
    getPaymentStatus.mockResolvedValue({
      invoice: {
        invoice_id: 'provider-id',
        api_ref: 'deposit-tx',
        currency: 'KES',
        value: '100.00',
        state: 'COMPLETE',
      },
    });
    const stored = {
      status: TransactionStatus.PENDING,
      providerRef: 'provider-id',
      id: 'deposit-tx',
      currency: 'KES',
      provider: 'INTASEND',
      type: TransactionType.DEPOSIT,
      userId: 'owner',
      amount: 100,
      metadata: {},
    };
    manager.find.mockResolvedValue([stored]);
    for (const body of [
      { state: 'CLEARING' },
      { status: 'CLEARING' },
      { state: 'COMPLETE', clearing_status: 'CLEARING' },
      { state: 'COMPLETE' },
      { state: 'COMPLETE' },
    ])
      await controller.handleIntaSendWebhook(req, 'verified-signature', {
        ...body,
        invoice_id: 'provider-id',
        challenge: 'shared-provider-secret',
      });
    expect(manager.increment.mock.calls.map((call) => call.slice(2))).toEqual([
      ['clearingBalance', 100],
      ['walletBalance', 100],
    ]);
    expect(manager.decrement).toHaveBeenCalledTimes(1);
    expect(manager.decrement).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'owner' },
      'clearingBalance',
      100,
    );
    expect(JSON.stringify(stored.metadata)).not.toContain(
      'shared-provider-secret',
    );
    expect(stored.status).toBe(TransactionStatus.SUCCESS);
  });

  it.each([
    ['104.00', '104', true],
    ['104.00', '103.99', false],
    ['99.99', '99.99', false],
    ['invalid', '100', false],
  ] as const)(
    'checks the original STK quote %s against the provider total %s',
    async (quoted, actual, accepted) => {
      const { controller, manager, getPaymentStatus } = makeController();
      const identity = {
        invoice_id: 'provider-id',
        currency: 'KES',
        api_ref: 'deposit-tx',
      };
      manager.find.mockResolvedValue([
        {
          id: identity.api_ref,
          provider: 'INTASEND',
          userId: 'owner',
          providerRef: identity.invoice_id,
          status: TransactionStatus.PENDING,
          type: TransactionType.DEPOSIT,
          amount: 100,
          currency: 'KES',
          metadata: {
            intaSendResponse: { invoice: { ...identity, value: quoted } },
          },
        },
      ]);
      getPaymentStatus.mockResolvedValue({
        invoice: { ...identity, value: actual, state: 'COMPLETE' },
      });
      const result = controller.handleIntaSendWebhook(
        req,
        'verified-signature',
        {
          ...identity,
          state: 'COMPLETE',
          value: '999',
        },
      );
      if (accepted) {
        await result;
        expect(manager.increment).toHaveBeenCalledWith(
          expect.anything(),
          { id: 'owner' },
          'walletBalance',
          100,
        );
      } else {
        await expect(result).rejects.toThrow('Unverified deposit invoice');
        expect(manager.increment).not.toHaveBeenCalled();
        expect(manager.save).not.toHaveBeenCalled();
      }
    },
  );

  it('releases clearing balance once when a deposit fails', async () => {
    const { controller, manager, getPaymentStatus } = makeController();
    getPaymentStatus.mockResolvedValue({
      invoice: {
        invoice_id: 'provider-id',
        api_ref: 'deposit-tx',
        currency: 'KES',
        value: '100.00',
        state: 'FAILED',
      },
    });
    manager.find.mockResolvedValue([
      {
        status: TransactionStatus.CLEARING,
        providerRef: 'provider-id',
        id: 'deposit-tx',
        currency: 'KES',
        provider: 'INTASEND',
        type: TransactionType.DEPOSIT,
        userId: 'owner',
        amount: 100,
        metadata: {},
      },
    ]);
    await controller.handleIntaSendWebhook(req, 'verified-signature', {
      invoice_id: 'provider-id',
      state: 'FAILED',
    });
    await controller.handleIntaSendWebhook(req, 'verified-signature', {
      invoice_id: 'provider-id',
      state: 'FAILED',
    });
    expect(manager.increment).not.toHaveBeenCalled();
    expect(manager.decrement).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    { value: '101' },
    { currency: 'USD' },
    { api_ref: 'other' },
    { invoice_id: 'other' },
    { state: 'PENDING' },
    { clearing_status: 'CLEARING' },
    { clearing_status: 'ON-HOLD' },
  ])('does not credit an unconfirmed deposit (%j)', async (mismatch) => {
    const { controller, manager, getPaymentStatus } = makeController();
    const tx = {
      id: 'deposit-tx',
      provider: 'INTASEND',
      providerRef: 'provider-id',
      status: TransactionStatus.PENDING,
      type: TransactionType.DEPOSIT,
      amount: 100,
      currency: 'KES',
    };
    manager.find.mockResolvedValue([tx]);
    getPaymentStatus.mockResolvedValue({
      invoice: mismatch && {
        invoice_id: 'provider-id',
        api_ref: tx.id,
        currency: 'KES',
        value: '100.00',
        state: 'COMPLETE',
        ...mismatch,
      },
    });
    await expect(
      controller.handleIntaSendWebhook(req, 'verified-signature', {
        invoice_id: 'provider-id',
        state: 'COMPLETE',
      }),
    ).rejects.toThrow();
    expect(manager.increment).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
    expect(tx.status).toBe(TransactionStatus.PENDING);
  });

  it('keeps a deposit with no local initiation result pending', async () => {
    const { controller, manager, getPaymentStatus } = makeController();
    manager.find.mockResolvedValue([
      {
        id: 'deposit-tx',
        provider: 'INTASEND',
        providerRef: null,
        status: TransactionStatus.PENDING,
        type: TransactionType.DEPOSIT,
      },
    ]);
    await expect(
      controller.handleIntaSendWebhook(req, 'verified-signature', {
        invoice_id: 'provider-id',
        state: 'COMPLETE',
      }),
    ).rejects.toThrow('Deposit initiation');
    expect(getPaymentStatus).not.toHaveBeenCalled();
    expect(manager.increment).not.toHaveBeenCalled();
  });

  it.each(['Stripe', 'Apple'])(
    'records a late legacy payment without overwriting %s entitlement',
    async (provider) => {
      const {
        controller,
        manager,
        findSubscriptionTransactions,
        getPaymentStatus,
      } = makeController();
      const storedTransaction = {
        id: 'legacy-transaction',
        type: TransactionType.SUBSCRIPTION,
        status: TransactionStatus.PENDING,
        provider: 'INTASEND',
        providerRef: 'provider-id',
        accountReference: 'legacy-reference',
        userId: 'owner',
        amount: 100,
        currency: 'KES',
        metadata: { subscriptionPaymentId: 'legacy-payment' },
      };
      const payment = {
        id: 'legacy-payment',
        userId: 'owner',
        subscriptionId: 'subscription',
        amount: 100,
        currency: 'KES',
        status: PaymentStatus.PENDING,
      };
      const subscription = {
        id: 'subscription',
        userId: 'owner',
        ...(provider === 'Apple'
          ? { appleContractId: 'Production:existing' }
          : { stripeSubscriptionId: 'sub_existing' }),
        status: 'ACTIVE',
      };
      findSubscriptionTransactions.mockResolvedValue([storedTransaction]);
      manager.findOne.mockImplementation((entity) =>
        Promise.resolve(entity === Transaction ? storedTransaction : payment),
      );
      manager.findOneBy.mockResolvedValue(subscription);
      manager.find.mockResolvedValue([subscription]);
      getPaymentStatus.mockResolvedValue({
        invoice: {
          invoice_id: 'provider-id',
          api_ref: 'legacy-reference',
          state: 'COMPLETE',
          currency: 'KES',
          value: 100,
        },
      });
      await controller.handleIntaSendWebhook(req, 'verified-signature', {
        invoice_id: 'provider-id',
        state: 'COMPLETE',
      });
      expect(manager.query).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        ['stripe-billing:owner'],
      );
      expect(getPaymentStatus).toHaveBeenCalledWith(
        'provider-id',
        'provider-id',
      );
      expect(manager.save).toHaveBeenCalledWith(
        SubscriptionPayment,
        expect.objectContaining({
          id: 'legacy-payment',
          status: PaymentStatus.COMPLETED,
          notes: expect.stringMatching(/reconciliation required/i),
          metadata: expect.objectContaining({ entitlementApplied: false }),
        }),
      );
      expect(
        manager.save.mock.calls.some(([entity]) => entity === Subscription),
      ).toBe(false);
      expect(manager.update).not.toHaveBeenCalled();
      expect(payment).toMatchObject({
        notes: expect.stringContaining(provider),
        status: PaymentStatus.COMPLETED,
      });
    },
  );
});
