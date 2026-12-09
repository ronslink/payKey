import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddIsTestAccountAndFilterStats1784800000000 implements MigrationInterface {
  name = 'AddIsTestAccountAndFilterStats1784800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
      ADD COLUMN IF NOT EXISTS "isTestAccount" boolean NOT NULL DEFAULT false
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_users_is_test_account"
      ON "users" ("isTestAccount")
      WHERE "isTestAccount" = true
    `);

    await queryRunner.query(`
      CREATE OR REPLACE VIEW subscription_tier_stats AS
      SELECT
        s.tier,
        COUNT(s.id) as subscriber_count,
        COALESCE(SUM(s.amount), 0) as total_mrr,
        s.currency,
        COALESCE(AVG(worker_counts.w_count), 0) as avg_workers
      FROM subscriptions s
      JOIN users u ON u.id = s."userId"
      LEFT JOIN (
        SELECT "userId", COUNT(id) as w_count
        FROM workers
        WHERE "isActive" = true
        GROUP BY "userId"
      ) worker_counts ON worker_counts."userId" = s."userId"
      WHERE s.status = 'ACTIVE'
        AND u."isTestAccount" = false
        AND u.role IN ('EMPLOYER', 'USER')
      GROUP BY s.tier, s.currency
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE OR REPLACE VIEW subscription_tier_stats AS
      SELECT
        s.tier,
        COUNT(s.id) as subscriber_count,
        COALESCE(SUM(s.amount), 0) as total_mrr,
        s.currency,
        COALESCE(AVG(worker_counts.w_count), 0) as avg_workers
      FROM subscriptions s
      LEFT JOIN (
        SELECT "userId", COUNT(id) as w_count
        FROM workers
        WHERE "isActive" = true
        GROUP BY "userId"
      ) worker_counts ON worker_counts."userId" = s."userId"
      WHERE s.status = 'ACTIVE'
      GROUP BY s.tier, s.currency
    `);

    await queryRunner.query(`DROP INDEX IF EXISTS "idx_users_is_test_account"`);

    await queryRunner.query(`
      ALTER TABLE "users"
      DROP COLUMN IF EXISTS "isTestAccount"
    `);
  }
}
