import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One refresh-token row per signed-in device instead of one per user.
 *
 * The unique rule on "userId" is dropped by lookup rather than by name,
 * because the table was created with an unnamed UNIQUE and Postgres chose
 * the name.
 */
export class RefreshTokenPerDevice1790500000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      DECLARE c record;
      BEGIN
        FOR c IN
          SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = rel.relnamespace
          JOIN pg_attribute att
            ON att.attrelid = rel.oid AND att.attnum = con.conkey[1]
          WHERE rel.relname = 'refresh_tokens'
            AND ns.nspname = current_schema()
            AND con.contype = 'u'
            AND array_length(con.conkey, 1) = 1
            AND att.attname = 'userId'
        LOOP
          EXECUTE format(
            'ALTER TABLE "refresh_tokens" DROP CONSTRAINT %I', c.conname
          );
        END LOOP;
      END $$;
    `);
    // The same rule held as a bare unique index, in case a database got it
    // that way. Left in place it would refuse a user's second device.
    await queryRunner.query(`
      DO $$
      DECLARE i record;
      BEGIN
        FOR i IN
          SELECT idx.relname
          FROM pg_index ix
          JOIN pg_class idx ON idx.oid = ix.indexrelid
          JOIN pg_class rel ON rel.oid = ix.indrelid
          JOIN pg_namespace ns ON ns.oid = rel.relnamespace
          JOIN pg_attribute att
            ON att.attrelid = rel.oid AND att.attnum = ix.indkey[0]
          WHERE rel.relname = 'refresh_tokens'
            AND ns.nspname = current_schema()
            AND ix.indisunique
            AND NOT ix.indisprimary
            AND ix.indnatts = 1
            AND att.attname = 'userId'
            AND NOT EXISTS (
              SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid
            )
        LOOP
          EXECUTE format('DROP INDEX %I', i.relname);
        END LOOP;
      END $$;
    `);
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" ADD COLUMN IF NOT EXISTS "replacedAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_refresh_tokens_userId" ON "refresh_tokens" ("userId")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_refresh_tokens_tokenId" ON "refresh_tokens" ("tokenId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_refresh_tokens_tokenId"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_refresh_tokens_userId"`);
    // Back to one row per user: keep each user's newest row.
    await queryRunner.query(`
      DELETE FROM "refresh_tokens" a
      USING "refresh_tokens" b
      WHERE a."userId" = b."userId" AND a."id" < b."id"
    `);
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" DROP COLUMN IF EXISTS "replacedAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" DROP COLUMN IF EXISTS "expiresAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" DROP COLUMN IF EXISTS "createdAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_userId_key" UNIQUE ("userId")`,
    );
  }
}
