import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { SubscriptionsController } from './subscriptions.controller';
import { FeatureAccessController } from './feature-access.controller';
import { Subscription } from './entities/subscription.entity';
import { SubscriptionPayment } from './entities/subscription-payment.entity';
import { PromotionalItem } from './entities/promotional-item.entity';
import { Campaign } from './entities/campaign.entity';
import { FeatureAccessService } from './feature-access.service';
import { MockDataService } from './mock-data.service';
import { UsersModule } from '../users/users.module';
import { PaymentsModule } from '../payments/payments.module';
import { Transaction } from '../payments/entities/transaction.entity';
import { DeviceToken } from '../notifications/entities/device-token.entity';
import { WorkersModule } from '../workers/workers.module';
import { User } from '../users/entities/user.entity';
import { NotificationsModule } from '../notifications/notifications.module';

import { SubscriptionCallbackController } from './subscription-callback.controller';
import { ImportFeatureGuard } from './import-feature.guard';
import { SubscriptionProcessor } from './subscription.processor';
import { SubscriptionScheduler } from './subscription.scheduler';
import { CampaignScheduler } from './campaign.scheduler';

import { AppleSubscriptionsController } from './apple-subscriptions.controller';
import { AppleSubscriptionsService } from './apple-subscriptions.service';
import { AppleVerifier } from './apple-verifier';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Subscription,
      SubscriptionPayment,
      PromotionalItem,
      Campaign,
      Transaction,
      DeviceToken,
      User,
    ]),
    BullModule.registerQueue({
      name: 'subscriptions',
    }),
    forwardRef(() => UsersModule),
    forwardRef(() => PaymentsModule),
    forwardRef(() => WorkersModule),
    NotificationsModule,
  ],
  controllers: [
    SubscriptionsController,
    AppleSubscriptionsController,
    FeatureAccessController,
    SubscriptionCallbackController,
  ],
  providers: [
    AppleVerifier,
    AppleSubscriptionsService,
    FeatureAccessService,
    MockDataService,
    ImportFeatureGuard,
    SubscriptionProcessor,
    SubscriptionScheduler,
    CampaignScheduler,
  ],
  exports: [FeatureAccessService, MockDataService, ImportFeatureGuard],
})
export class SubscriptionsModule {}
