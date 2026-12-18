import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreatePasswordResetTokensTable1784900000000 implements MigrationInterface {
  name = 'CreatePasswordResetTokensTable1784900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL,
        "codeHash" text NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "usedAt" timestamptz,
        "attempts" smallint NOT NULL DEFAULT 0,
        "requestedBy" text NOT NULL DEFAULT 'SELF',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_password_reset_tokens_id" PRIMARY KEY ("id"),
        CONSTRAINT "FK_password_reset_tokens_userId"
          FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user_id"
      ON "password_reset_tokens" ("userId")
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user_active"
      ON "password_reset_tokens" ("userId", "createdAt" DESC)
      WHERE "usedAt" IS NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_password_reset_tokens_user_active"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_password_reset_tokens_user_id"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "password_reset_tokens"`);
  }
}
