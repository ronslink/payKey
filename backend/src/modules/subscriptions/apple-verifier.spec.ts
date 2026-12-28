import {
  AutoRenewStatus,
  InAppOwnershipType,
  NotificationTypeV2,
  SignedDataVerifier,
  Status,
  Type,
  VerificationException,
  VerificationStatus,
} from '@apple/app-store-server-library';
import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { generateKeyPairSync } from 'node:crypto';
import { AppleVerifier } from './apple-verifier';

const { privateKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const config = (key = privateKey.replace(/\n/g, '\\n')) =>
  new ConfigService({
    APPLE_IAP_KEY_ID: 'test',
    APPLE_IAP_ISSUER_ID: 'test',
    APPLE_IAP_PRIVATE_KEY: key,
  });
const now = Date.now();
const originalTransactionId = '123';
const transaction = {
  originalTransactionId,
  transactionId: '456',
  environment: 'Production',
  productId: 'paydome.gold.monthly',
  type: Type.AUTO_RENEWABLE_SUBSCRIPTION,
  inAppOwnershipType: InAppOwnershipType.PURCHASED,
  appAccountToken: 'C372ECB1-13A3-4329-A5EA-2A2EAEDBCB7A',
  purchaseDate: now - 60_000,
  signedDate: now - 1_000,
  expiresDate: now + 600_000,
};
const renewal = {
  originalTransactionId,
  autoRenewStatus: AutoRenewStatus.ON,
  signedDate: now,
};
const last = {
  originalTransactionId,
  signedTransactionInfo: 'latest',
  signedRenewalInfo: 'renewal',
  status: Status.ACTIVE,
};
const response = {
  bundleId: 'com.paykey.app',
  appAppleId: 6757341780,
  environment: 'Production',
  data: [
    {
      lastTransactions: [
        {
          ...last,
          originalTransactionId: '999',
          signedTransactionInfo: 'other',
        },
        last,
      ],
    },
  ],
};

describe('AppleVerifier', () => {
  const verifier = new AppleVerifier(config());

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['', 'broken-key'])(
    'disables verification with missing or malformed credentials (%s)',
    async (key) => {
      const disabled = new AppleVerifier(config(key));
      expect(disabled.isConfigured()).toBe(false);
      await expect(disabled.verifyTransaction('signed')).rejects.toThrow(
        ServiceUnavailableException,
      );
    },
  );

  it('uses the Apple library to reject unsigned transactions and notifications before making any requests', async () => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('unexpected network request'));
    expect(verifier.isConfigured()).toBe(true);
    await expect(verifier.verifyTransaction('not-signed')).rejects.toThrow(
      BadRequestException,
    );
    await expect(verifier.verifyNotification('not-signed')).rejects.toThrow(
      BadRequestException,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  // Exercise the real Apple API client with a temporary local signing key.
  // Only Apple's decoded signatures and the HTTP response are simulated.
  function simulate(status = Status.ACTIVE, body = {}) {
    const data =
      status === Status.ACTIVE
        ? response.data
        : [{ lastTransactions: [{ ...last, status }] }];
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(Response.json({ ...response, data, ...body }));
    const verify = jest
      .spyOn(SignedDataVerifier.prototype, 'verifyAndDecodeTransaction')
      .mockResolvedValue(transaction);
    const renew = jest
      .spyOn(SignedDataVerifier.prototype, 'verifyAndDecodeRenewalInfo')
      .mockResolvedValue(renewal);
    const notify = jest
      .spyOn(SignedDataVerifier.prototype, 'verifyAndDecodeNotification')
      .mockResolvedValue({
        notificationType: NotificationTypeV2.DID_RENEW,
        data: {
          signedTransactionInfo: 'notified',
          signedRenewalInfo: 'notifiedRenewal',
        },
      });
    return { fetch, verify, renew, notify };
  }

  it('uses the latest status in the matching chain after an upgrade, even for an old restore', async () => {
    const { fetch, verify, renew } = simulate();
    verify.mockResolvedValueOnce({
      ...transaction,
      productId: 'Core',
      transactionId: '123',
      isUpgraded: true,
    });
    const result = await verifier.verifyTransaction('old');
    expect(fetch.mock.calls[0][0]).toContain(
      'https://api.storekit.apple.com/inApps/v1/subscriptions/123',
    );
    expect(verify.mock.calls).toEqual([['old'], ['latest']]);
    expect(renew).toHaveBeenCalledWith('renewal');
    expect(result).toEqual({
      environment: 'Production',
      originalTransactionId,
      productId: transaction.productId,
      transactionId: '456',
      accountToken: transaction.appAccountToken.toLowerCase(),
      active: true,
      revoked: false,
      autoRenew: true,
      billingRetry: false,
      expiresAt: new Date(transaction.expiresDate),
      purchasedAt: new Date(transaction.purchaseDate),
      signedAt: new Date(renewal.signedDate),
    });
  });

  it('uses only sandbox status after independent sandbox verification', async () => {
    const { fetch, verify } = simulate(Status.ACTIVE, {
      environment: 'Sandbox',
      appAppleId: undefined,
    });
    verify
      .mockRejectedValueOnce(
        new VerificationException(VerificationStatus.INVALID_ENVIRONMENT),
      )
      .mockResolvedValue({ ...transaction, environment: 'Sandbox' });
    await expect(verifier.verifyTransaction('sandbox')).resolves.toMatchObject({
      environment: 'Sandbox',
    });
    expect(verify.mock.calls).toEqual([['sandbox'], ['sandbox'], ['latest']]);
    expect(fetch.mock.calls[0][0]).toContain(
      'https://api.storekit-sandbox.apple.com/',
    );
  });

  it('distinguishes a retryable OCSP failure from invalid input', async () => {
    const { verify, fetch } = simulate();
    verify.mockRejectedValue(
      new VerificationException(
        VerificationStatus.RETRYABLE_VERIFICATION_FAILURE,
      ),
    );
    await expect(verifier.verifyTransaction('signed')).rejects.toThrow(
      ServiceUnavailableException,
    );
    expect(verify).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('acknowledges a verified test notification without requesting a transaction', async () => {
    const { fetch, notify } = simulate();
    notify.mockResolvedValue({ notificationType: NotificationTypeV2.TEST });
    await expect(verifier.verifyNotification('test')).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('checks nested notification signatures and ignores a replayed renewal after a refund', async () => {
    const { verify, renew } = simulate(Status.REVOKED);
    await expect(verifier.verifyNotification('renewed')).resolves.toMatchObject(
      { active: false, revoked: true, autoRenew: false },
    );
    expect(verify.mock.calls).toEqual([['notified'], ['latest']]);
    expect(renew.mock.calls).toEqual([['notifiedRenewal'], ['renewal']]);
  });

  it('rejects a notification containing a different renewal chain', async () => {
    const { renew, fetch } = simulate();
    renew.mockResolvedValueOnce({ ...renewal, originalTransactionId: 'other' });
    await expect(verifier.verifyNotification('signed')).rejects.toThrow(
      BadRequestException,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retains the plan through paid time when auto-renew is off', async () => {
    const { renew } = simulate();
    renew.mockResolvedValue({
      ...renewal,
      autoRenewStatus: AutoRenewStatus.OFF,
    });
    await expect(verifier.refresh('123', 'Production')).resolves.toMatchObject({
      active: true,
      autoRenew: false,
    });
  });

  it('extends access only until the signed billing grace period ends', async () => {
    const { verify, renew } = simulate(Status.BILLING_GRACE_PERIOD);
    verify.mockResolvedValue({ ...transaction, expiresDate: now - 30_000 });
    renew.mockResolvedValue({
      ...renewal,
      gracePeriodExpiresDate: now + 60_000,
    });
    await expect(verifier.refresh('123', 'Production')).resolves.toMatchObject({
      active: true,
      expiresAt: new Date(now + 60_000),
    });
  });

  it.each([Status.EXPIRED, Status.BILLING_RETRY, Status.REVOKED])(
    'does not grant access for inactive status %s',
    async (status) => {
      simulate(status);
      await expect(
        verifier.refresh('123', 'Production'),
      ).resolves.toMatchObject({ active: false });
    },
  );

  it.each([
    { isUpgraded: true },
    { revocationDate: now },
    { expiresDate: now - 1 },
  ])('denies access despite an active report for %j', async (change) => {
    const { verify } = simulate();
    verify.mockResolvedValue({ ...transaction, ...change });
    await expect(verifier.refresh('123', 'Production')).resolves.toMatchObject({
      active: false,
    });
  });

  it.each([
    { appAppleId: 1 },
    { bundleId: 'another.app' },
    { environment: 'Sandbox' },
    { data: [] },
  ])('fails closed on mismatched status for %j', async (change) => {
    simulate(Status.ACTIVE, change);
    await expect(verifier.refresh('123', 'Production')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('rejects a signed non-subscription purchase before a status request', async () => {
    const { verify, fetch } = simulate();
    verify.mockResolvedValueOnce({ ...transaction, type: Type.CONSUMABLE });
    await expect(verifier.verifyTransaction('one-off')).rejects.toThrow(
      BadRequestException,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { originalTransactionId: 'other' },
    { inAppOwnershipType: InAppOwnershipType.FAMILY_SHARED },
  ])(
    'refuses another subscription owner in the status response %j',
    async (change) => {
      const { verify } = simulate();
      verify.mockResolvedValue({ ...transaction, ...change });
      await expect(verifier.refresh('123', 'Production')).rejects.toThrow(
        ServiceUnavailableException,
      );
    },
  );

  it.each([{ originalTransactionId: 'other' }, { appAccountToken: 'other' }])(
    'refuses a mismatched renewal record %j',
    async (change) => {
      const { renew } = simulate();
      renew.mockResolvedValue({ ...renewal, ...change });
      await expect(verifier.refresh('123', 'Production')).rejects.toThrow(
        ServiceUnavailableException,
      );
    },
  );

  it('requires a signed end date for a grace extension', async () => {
    simulate(Status.BILLING_GRACE_PERIOD);
    await expect(verifier.refresh('123', 'Production')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('rejects mismatched app account tokens', async () => {
    const { verify } = simulate();
    verify.mockResolvedValueOnce({ ...transaction, appAccountToken: 'other' });
    await expect(verifier.verifyTransaction('old')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('returns a retryable response while a purchase is newer than the API report', async () => {
    const { verify } = simulate();
    verify.mockResolvedValueOnce({ ...transaction, purchaseDate: now });
    await expect(verifier.verifyTransaction('new')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('does not expose Apple errors or credentials to clients', async () => {
    const { fetch } = simulate();
    fetch.mockRejectedValueOnce(new Error('sensitive credential'));
    await expect(verifier.verifyTransaction('signed')).rejects.toThrow(
      'App Store verification unavailable. Please retry.',
    );
  });
});
