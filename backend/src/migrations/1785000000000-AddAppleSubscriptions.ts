import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAppleSubscriptions1785000000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`
      ALTER TABLE "users" ADD COLUMN "appleAccountToken" uuid NOT NULL UNIQUE DEFAULT gen_random_uuid();
      ALTER TABLE "subscriptions" ADD COLUMN "appleContractId" varchar UNIQUE;
      CREATE TABLE "apple_subscription_states" (
        "id" varchar PRIMARY KEY,
        "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "environment" varchar NOT NULL CHECK ("environment" IN ('Production','Sandbox')),
        "originalTransactionId" varchar NOT NULL,
        "transactionId" varchar NOT NULL,
        "productId" varchar NOT NULL,
        "signedAt" timestamptz NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "active" boolean NOT NULL,
        "revoked" boolean NOT NULL,
        "checkAfter" timestamptz
      );
      CREATE INDEX "idx_apple_subscription_owner" ON "apple_subscription_states" ("userId");
      CREATE INDEX "idx_apple_subscription_refresh" ON "apple_subscription_states" ("checkAfter");
    `);
  }

  async down(queryRunner: QueryRunner) {
    // Don't detach paid contracts and leave untracked paid access behind.
    const active: unknown = await queryRunner.query(
      'SELECT 1 FROM "subscriptions" WHERE "appleContractId" IS NOT NULL LIMIT 1',
    );
    if (!Array.isArray(active) || active.length)
      throw new Error('Resolve active Apple subscriptions before rollback');
    await queryRunner.query(`
      DROP TABLE "apple_subscription_states";
      ALTER TABLE "subscriptions" DROP COLUMN "appleContractId";
      ALTER TABLE "users" DROP COLUMN "appleAccountToken";
    `);
  }
}
