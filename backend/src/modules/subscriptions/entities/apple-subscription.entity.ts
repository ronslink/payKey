import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

// One binding per Apple subscription chain, retained across expiry and
// replacement by a different billing provider. No signed payloads are stored.
@Entity('apple_subscription_states')
export class AppleSubscriptionState {
  @PrimaryColumn()
  id: string; // Environment + originalTransactionId

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Index()
  @Column('uuid')
  userId: string;

  @Column('varchar')
  environment: 'Production' | 'Sandbox';

  @Column()
  originalTransactionId: string;

  @Column()
  transactionId: string;

  @Column()
  productId: string;

  @Column('timestamptz')
  signedAt: Date;

  @Column('timestamptz')
  expiresAt: Date;

  @Column()
  active: boolean;

  @Column()
  revoked: boolean;

  @Index()
  @Column({ type: 'timestamptz', nullable: true })
  checkAfter: Date | null;
}
