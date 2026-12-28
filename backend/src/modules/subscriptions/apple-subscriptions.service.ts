import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { DataSource, EntityManager, LessThanOrEqual } from 'typeorm';
import { isUUID } from 'class-validator';
import { User, UserTier } from '../users/entities/user.entity';
import { StripeService } from '../payments/stripe.service';
import { AppleVerifier, AppleStatus } from './apple-verifier';
import { AppleSubscriptionState } from './entities/apple-subscription.entity';
import {
  Subscription,
  SubscriptionStatus,
  SubscriptionTier,
  RenewalMethod,
} from './entities/subscription.entity';
import {
  PaymentStatus,
  SubscriptionPayment,
} from './entities/subscription-payment.entity';

const products = [
  { productId: 'Core', tier: SubscriptionTier.BASIC, billingPeriod: 'monthly' },
  {
    productId: 'paydome.basic.annual',
    tier: SubscriptionTier.BASIC,
    billingPeriod: 'yearly',
  },
  {
    productId: 'paydome.gold.monthly',
    tier: SubscriptionTier.GOLD,
    billingPeriod: 'monthly',
  },
  {
    productId: 'paydome.gold.annual',
    tier: SubscriptionTier.GOLD,
    billingPeriod: 'yearly',
  },
  {
    productId: 'paydome.platinum.monthly',
    tier: SubscriptionTier.PLATINUM,
    billingPeriod: 'monthly',
  },
  {
    productId: 'paydome.platinum.annual',
    tier: SubscriptionTier.PLATINUM,
    billingPeriod: 'yearly',
  },
] as const;
const unavailable =
  'Apple subscriptions are temporarily unavailable. Please try again later.';
const blocked =
  'An existing plan or pending payment is linked to this account. Wait for it to end before subscribing through Apple.';
const wrongAccount = 'Sign in to the PayDome account used for this purchase.';
const minute = 60_000;

@Injectable()
export class AppleSubscriptionsService {
  private readonly logger = new Logger(AppleSubscriptionsService.name);
  private readonly sandboxUsers: Set<string>;

  constructor(
    private readonly db: DataSource,
    private readonly verifier: AppleVerifier,
    private readonly stripe: StripeService,
    config: ConfigService,
  ) {
    this.sandboxUsers = new Set(
      (config.get<string>('APPLE_IAP_SANDBOX_USER_IDS') || '')
        .split(',')
        .map((id) => id.trim().toLowerCase())
        .filter((id) => isUUID(id)),
    );
  }

  private async account(manager: EntityManager, userId: string) {
    const user = await manager.findOne(User, {
      where: { id: userId },
      select: {
        id: true,
        email: true,
        tier: true,
        stripeCustomerId: true,
        appleAccountToken: true,
      },
    });
    if (!user) throw new NotFoundException('Account unavailable');
    return user;
  }

  private async hasConflict(
    manager: EntityManager,
    user: User,
    subscriptions: Subscription[],
  ) {
    if (
      subscriptions.some(
        (s) =>
          !s.appleContractId &&
          ((s.stripeSubscriptionId &&
            s.status !== SubscriptionStatus.CANCELLED) ||
            (s.tier !== SubscriptionTier.FREE &&
              (s.status === SubscriptionStatus.ACTIVE ||
                s.status === SubscriptionStatus.PAST_DUE ||
                (s.status === SubscriptionStatus.CANCELLED &&
                  s.endDate &&
                  s.endDate > new Date())))),
      )
    )
      return true;
    if (
      user.tier !== UserTier.FREE &&
      !subscriptions.some((s) => s.appleContractId)
    )
      return true;
    if (
      await manager.findOneBy(SubscriptionPayment, {
        userId: user.id,
        status: PaymentStatus.PENDING,
      })
    )
      return true;
    try {
      await this.stripe.assertNoPayableSubscriptionCheckout(
        user.id,
        user.email,
        user.stripeCustomerId,
      );
    } catch (error) {
      if (error instanceof BadRequestException) return true;
      throw new ServiceUnavailableException(unavailable);
    }
    return false;
  }

  async catalog(userId: string) {
    const user = await this.account(this.db.manager, userId);
    const subscriptions = await this.db.manager.findBy(Subscription, {
      userId,
    });
    const hasAppleSubscription = subscriptions.some((s) => !!s.appleContractId);
    let blockReason: string | null = null;
    if (!this.verifier.isConfigured()) blockReason = unavailable;
    else if (
      !hasAppleSubscription &&
      (await this.hasConflict(this.db.manager, user, subscriptions))
    )
      blockReason = blocked;
    return {
      accountToken: user.appleAccountToken,
      products,
      canPurchase: !blockReason && !hasAppleSubscription,
      blockReason,
      hasAppleSubscription,
    };
  }

  async verify(userId: string, signedTransaction: string) {
    return this.apply(
      await this.verifier.verifyTransaction(signedTransaction),
      userId,
    );
  }

  async notify(signedPayload: string) {
    const status = await this.verifier.verifyNotification(signedPayload);
    if (status) await this.apply(status);
  }

  private async lock(manager: EntityManager, userId: string) {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      'stripe-billing:' + userId,
    ]);
  }

  private async apply(status: AppleStatus, expectedUserId?: string) {
    const plan = products.find((p) => p.productId === status.productId);
    if (!plan) throw new BadRequestException('Unknown Apple subscription.');
    const id = status.environment + ':' + status.originalTransactionId;
    return this.db.transaction(async (manager) => {
      // Serialize first claims as well as subsequent deliveries for the same chain.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'apple:' + id,
      ]);
      const previous = await manager.findOneBy(AppleSubscriptionState, { id });
      let userId = previous?.userId;
      if (!userId && status.accountToken && isUUID(status.accountToken)) {
        userId = (
          await manager.findOneBy(User, {
            appleAccountToken: status.accountToken,
          })
        )?.id;
      }
      if (!userId || (expectedUserId && userId !== expectedUserId))
        throw new ForbiddenException(wrongAccount);
      if (status.environment === 'Sandbox' && !this.sandboxUsers.has(userId)) {
        throw new ForbiddenException(
          'Sandbox purchases require an approved test account.',
        );
      }

      await this.lock(manager, userId);
      const user = await this.account(manager, userId);
      if (status.accountToken && status.accountToken !== user.appleAccountToken)
        throw new ForbiddenException(wrongAccount);
      if (
        previous &&
        (previous.signedAt > status.signedAt ||
          (previous.signedAt.getTime() === status.signedAt.getTime() &&
            previous.revoked &&
            !status.revoked))
      ) {
        const tier = products.find(
          (p) => p.productId === previous.productId,
        )?.tier;
        return {
          accepted: true,
          active: previous.active,
          productId: previous.productId,
          tier: previous.active ? tier : UserTier.FREE,
        };
      }

      const active =
        status.active && !status.revoked && status.expiresAt > new Date();
      const subscriptions = await manager.find(Subscription, {
        where: { userId },
        order: { updatedAt: 'DESC' },
      });
      const current = subscriptions.find((s) => s.appleContractId === id);
      if (active) {
        if (
          !current &&
          (subscriptions.some((s) => s.appleContractId) ||
            (await this.hasConflict(manager, user, subscriptions)))
        ) {
          throw new ConflictException(blocked);
        }
        // A delayed callback from a cancelled Stripe contract must never
        // override the Apple tier, including when that contract used another row.
        if (!current) {
          for (const prior of subscriptions) {
            if (
              prior.stripeSubscriptionId &&
              prior.status === SubscriptionStatus.CANCELLED
            ) {
              await manager.update(
                Subscription,
                { id: prior.id },
                {
                  stripeSubscriptionId: () => 'NULL',
                  stripePriceId: () => 'NULL',
                },
              );
            }
          }
        }
        // Keep a single current row, including when upgrading in the same group.
        const row =
          current ??
          subscriptions.find((s) => s.status === SubscriptionStatus.ACTIVE) ??
          subscriptions[0] ??
          manager.create(Subscription, { userId });
        Object.assign(row, {
          appleContractId: id,
          tier: plan.tier,
          status: SubscriptionStatus.ACTIVE,
          billingPeriod: plan.billingPeriod,
          startDate: status.purchasedAt,
          endDate: status.expiresAt,
          autoRenewal: status.autoRenew,
          // Apple handles renewal and prices. Never schedule a local collection.
          nextBillingDate: null,
          pendingTier: null,
          gracePeriodEndDate: null,
          lockedPrice: null,
          stripeSubscriptionId: null,
          stripePriceId: null,
          amount: null,
          renewalMethod: RenewalMethod.NOTIFICATION,
          appliedPromoId: null,
          promoDiscountAmount: null,
        });
        await manager.save(Subscription, row);
        await manager.update(
          User,
          { id: userId },
          { tier: UserTier[plan.tier] },
        );
      } else if (current) {
        await this.expire(
          manager,
          current,
          !!status.billingRetry && !status.revoked,
        );
      }

      // Renewals can arrive just after the previous period ends. Recheck
      // recently lapsed contracts and any that Apple is actively retrying.
      const recheck =
        !status.revoked &&
        (status.billingRetry ||
          status.expiresAt.getTime() > Date.now() - 24 * 60 * minute);
      await manager.save(AppleSubscriptionState, {
        id,
        userId,
        environment: status.environment,
        originalTransactionId: status.originalTransactionId,
        transactionId: status.transactionId,
        productId: plan.productId,
        signedAt: status.signedAt,
        expiresAt: status.expiresAt,
        active,
        revoked: status.revoked,
        checkAfter: active
          ? new Date(
              Math.min(
                status.expiresAt.getTime(),
                Date.now() + 6 * 60 * minute,
              ),
            )
          : recheck
            ? new Date(Date.now() + 60 * minute)
            : null,
      });
      return {
        accepted: true,
        active,
        productId: plan.productId,
        tier: active ? plan.tier : UserTier.FREE,
      };
    });
  }

  private async expire(
    manager: EntityManager,
    row: Subscription,
    retainContract: boolean,
  ) {
    await manager.update(
      Subscription,
      { id: row.id },
      {
        status: SubscriptionStatus.EXPIRED,
        appleContractId: retainContract ? row.appleContractId : null,
        tier: SubscriptionTier.FREE,
        autoRenewal: false,
        nextBillingDate: null,
      },
    );
    await manager.update(
      User,
      { id: row.userId, tier: UserTier[row.tier] },
      { tier: UserTier.FREE },
    );
  }

  // Catch missed renewals and enforce the last verified expiry even when Apple
  // is unreachable. Leave failed refreshes eligible for another attempt.
  @Cron('* * * * *', { waitForCompletion: true })
  async reconcileDue() {
    const due = await this.db.manager.find(AppleSubscriptionState, {
      where: { checkAfter: LessThanOrEqual(new Date()) },
      order: { checkAfter: 'ASC' },
      take: 100,
    });
    for (const entry of due) {
      try {
        await this.apply(
          await this.verifier.refresh(
            entry.originalTransactionId,
            entry.environment,
          ),
          entry.userId,
        );
      } catch {
        this.logger.warn('Apple subscription refresh deferred');
        await this.db.transaction(async (manager) => {
          await this.lock(manager, entry.userId);
          const fresh = await manager.findOneBy(AppleSubscriptionState, {
            id: entry.id,
          });
          if (!fresh?.checkAfter || fresh.checkAfter > new Date()) return;
          if (fresh.expiresAt <= new Date()) {
            const row = await manager.findOneBy(Subscription, {
              userId: fresh.userId,
              appleContractId: fresh.id,
            });
            if (row && row.endDate && row.endDate <= new Date())
              await this.expire(manager, row, true);
            fresh.active = false;
          }
          fresh.checkAfter = new Date(Date.now() + 5 * minute);
          await manager.save(AppleSubscriptionState, fresh);
        });
      }
    }
  }
}
