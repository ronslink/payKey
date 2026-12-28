import {
  AppStoreServerAPIClient,
  AutoRenewStatus,
  Environment,
  InAppOwnershipType,
  JWSTransactionDecodedPayload,
  NotificationTypeV2,
  SignedDataVerifier,
  Status,
  Type,
  VerificationException,
  VerificationStatus,
} from '@apple/app-store-server-library';
import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPrivateKey } from 'node:crypto';
import { appleRootCertificates } from './apple-verifier-roots';

const bundleId = 'com.paykey.app';
const appAppleId = 6757341780;
type AppleEnvironment = 'Production' | 'Sandbox';

export interface AppleStatus {
  environment: AppleEnvironment;
  originalTransactionId: string;
  transactionId: string;
  productId: string;
  accountToken: string | null;
  active: boolean;
  expiresAt: Date;
  purchasedAt: Date;
  signedAt: Date;
  autoRenew: boolean;
  billingRetry?: boolean;
  revoked: boolean;
}

function unavailable() {
  return new ServiceUnavailableException(
    'App Store verification unavailable. Please retry.',
  );
}

function invalid() {
  return new BadRequestException('Invalid App Store subscription.');
}

@Injectable()
export class AppleVerifier {
  private readonly stores = new Map<
    AppleEnvironment,
    {
      verifier: SignedDataVerifier;
      api: AppStoreServerAPIClient;
    }
  >();

  constructor(config: ConfigService) {
    const keyId = config.get<string>('APPLE_IAP_KEY_ID')?.trim();
    const issuerId = config.get<string>('APPLE_IAP_ISSUER_ID')?.trim();
    const key = config
      .get<string>('APPLE_IAP_PRIVATE_KEY')
      ?.trim()
      .replace(/\\n/g, '\n');
    if (!key || !keyId || !issuerId) return;
    try {
      if (
        createPrivateKey(key).asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      )
        return;
    } catch {
      return; // An invalid IAP configuration must not interrupt other billing.
    }
    for (const env of [Environment.PRODUCTION, Environment.SANDBOX] as const) {
      this.stores.set(env, {
        verifier: new SignedDataVerifier(
          appleRootCertificates,
          true,
          env,
          bundleId,
          appAppleId,
        ),
        api: new AppStoreServerAPIClient(key, keyId, issuerId, bundleId, env),
      });
    }
  }

  isConfigured(): boolean {
    return this.stores.size === 2;
  }

  verifyTransaction(signedTransaction: string): Promise<AppleStatus> {
    return this.verifyIncoming(async (verifier, environment) => {
      const transaction =
        await verifier.verifyAndDecodeTransaction(signedTransaction);
      return this.reconcile(transaction, environment);
    });
  }

  verifyNotification(signedPayload: string): Promise<AppleStatus | null> {
    return this.verifyIncoming(async (verifier, environment) => {
      const { notificationType, data } =
        await verifier.verifyAndDecodeNotification(signedPayload);
      if (
        notificationType === NotificationTypeV2.TEST ||
        !data?.signedTransactionInfo
      )
        return null;
      const transaction = await verifier.verifyAndDecodeTransaction(
        data.signedTransactionInfo,
      );
      if (transaction.type !== Type.AUTO_RENEWABLE_SUBSCRIPTION) return null;
      if (data.signedRenewalInfo) {
        const renewal = await verifier.verifyAndDecodeRenewalInfo(
          data.signedRenewalInfo,
        );
        if (renewal.originalTransactionId !== transaction.originalTransactionId)
          throw invalid();
      }
      return this.reconcile(transaction, environment);
    });
  }

  private async verifyIncoming<T>(
    verify: (
      verifier: SignedDataVerifier,
      environment: AppleEnvironment,
    ) => Promise<T>,
  ): Promise<T> {
    // Sandbox notifications may omit appAppleId. Reverify with the sandbox
    // verifier only for a context mismatch, never in unsigned Xcode mode.
    for (const [environment, { verifier }] of this.stores) {
      try {
        return await verify(verifier, environment);
      } catch (error) {
        if (!(error instanceof VerificationException)) throw error;
        if (error.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE)
          throw unavailable();
        if (
          environment === 'Production' &&
          (error.status === VerificationStatus.INVALID_ENVIRONMENT ||
            error.status === VerificationStatus.INVALID_APP_IDENTIFIER)
        )
          continue;
        throw invalid();
      }
    }
    throw unavailable();
  }

  // A replay, a delayed notification or a restored older transaction must
  // never decide the current plan. Only Apple's latest status can do so.
  private async reconcile(
    transaction: JWSTransactionDecodedPayload,
    environment: AppleEnvironment,
  ): Promise<AppleStatus> {
    if (
      !transaction.originalTransactionId ||
      transaction.type !== Type.AUTO_RENEWABLE_SUBSCRIPTION ||
      transaction.inAppOwnershipType !== InAppOwnershipType.PURCHASED
    )
      throw invalid();
    const current = await this.refresh(
      transaction.originalTransactionId,
      environment,
    );
    if (
      transaction.appAccountToken &&
      current.accountToken &&
      transaction.appAccountToken.toLowerCase() !== current.accountToken
    )
      throw invalid();
    if (
      transaction.purchaseDate &&
      transaction.purchaseDate > current.purchasedAt.getTime()
    ) {
      // The API may not have caught up with a purchase yet. Leave it unfinished.
      throw unavailable();
    }
    return current;
  }

  async refresh(
    originalTransactionId: string,
    environment: AppleEnvironment,
  ): Promise<AppleStatus> {
    const store = this.stores.get(environment);
    if (!store) throw unavailable();
    const { api, verifier } = store;
    try {
      const response = await api.getAllSubscriptionStatuses(
        originalTransactionId,
      );
      if (
        response.bundleId !== bundleId ||
        response.environment !== environment ||
        (environment === 'Production' && response.appAppleId !== appAppleId)
      )
        throw unavailable();
      const last = response.data
        ?.flatMap((group) => group.lastTransactions ?? [])
        .find((item) => item.originalTransactionId === originalTransactionId);
      if (
        !last?.signedTransactionInfo ||
        last.status === undefined ||
        !Object.values(Status).includes(last.status)
      )
        throw unavailable();

      const transaction = await verifier.verifyAndDecodeTransaction(
        last.signedTransactionInfo,
      );
      const renewal = last.signedRenewalInfo
        ? await verifier.verifyAndDecodeRenewalInfo(last.signedRenewalInfo)
        : undefined;
      if (
        transaction.originalTransactionId !== originalTransactionId ||
        transaction.type !== Type.AUTO_RENEWABLE_SUBSCRIPTION ||
        transaction.inAppOwnershipType !== InAppOwnershipType.PURCHASED ||
        !transaction.productId ||
        !transaction.transactionId ||
        !transaction.purchaseDate ||
        !transaction.expiresDate ||
        !transaction.signedDate ||
        (renewal && renewal.originalTransactionId !== originalTransactionId)
      )
        throw unavailable();

      const accountToken = transaction.appAccountToken?.toLowerCase() ?? null;
      if (
        accountToken &&
        renewal?.appAccountToken &&
        accountToken !== renewal.appAccountToken.toLowerCase()
      )
        throw unavailable();

      const status: Status = last.status;
      const grace = status === Status.BILLING_GRACE_PERIOD;
      const expiresAt = grace
        ? renewal?.gracePeriodExpiresDate
        : transaction.expiresDate;
      if (!expiresAt) throw unavailable();
      const revoked =
        status === Status.REVOKED || transaction.revocationDate !== undefined;
      const active =
        !revoked &&
        !transaction.isUpgraded &&
        (status === Status.ACTIVE || grace) &&
        expiresAt > Date.now();
      return {
        environment,
        originalTransactionId,
        transactionId: transaction.transactionId,
        productId: transaction.productId,
        accountToken,
        active,
        revoked,
        expiresAt: new Date(expiresAt),
        purchasedAt: new Date(transaction.purchaseDate),
        signedAt: new Date(
          Math.max(transaction.signedDate, renewal?.signedDate ?? 0),
        ),
        billingRetry: status === Status.BILLING_RETRY,
        autoRenew: !revoked && renewal?.autoRenewStatus === AutoRenewStatus.ON,
      };
    } catch {
      // Fail closed on outages or unverifiable API responses. Don't include
      // sensitive API errors, bearer credentials or transaction data.
      throw unavailable();
    }
  }
}
