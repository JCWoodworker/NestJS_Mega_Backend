import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `authorized_at` is when the user last went through Schwab's consent
 * screen. Schwab ends a login 7 days after that, however often it is
 * refreshed. Rows that exist already stay NULL: when they were authorized
 * was never stored, so their deadline is unknown until the next reconnect.
 */
export class SchwabLoginDeadlineAndEvents1790600000000
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "schwab_tokens" ADD COLUMN IF NOT EXISTS "authorized_at" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "schwab_auth_events" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" character varying NOT NULL,
        "kind" character varying(32) NOT NULL,
        "detail" text,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_schwab_auth_events" PRIMARY KEY ("id"),
        CONSTRAINT "FK_schwab_auth_events_user_id"
          FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_schwab_auth_events_user_created"
        ON "schwab_auth_events" ("user_id", "created_at")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_schwab_auth_events_user_created"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "schwab_auth_events"`);
    await queryRunner.query(
      `ALTER TABLE "schwab_tokens" DROP COLUMN IF EXISTS "authorized_at"`,
    );
  }
}
