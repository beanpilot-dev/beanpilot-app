-- Complete the Better Auth JWT schema used by HTTPS MCP OAuth.
CREATE TABLE IF NOT EXISTS jwks (
  id text PRIMARY KEY,
  "publicKey" text NOT NULL,
  "privateKey" text NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "expiresAt" timestamptz,
  alg text,
  crv text
);
--> statement-breakpoint
-- Keep existing composite uniqueness while providing Better Auth's row ID.
ALTER TABLE "oauthClientResource"
  ADD COLUMN IF NOT EXISTS id text NOT NULL DEFAULT gen_random_uuid()::text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_client_resource_id
  ON "oauthClientResource" (id);
--> statement-breakpoint
-- The provider stores resource identifiers (URLs), not oauthResource row IDs.
-- Convert only when the legacy ID foreign key exists, making replay safe.
DO $$
DECLARE
  legacy_constraint text;
BEGIN
  SELECT constraint_info.conname INTO legacy_constraint
  FROM pg_constraint AS constraint_info
  JOIN pg_attribute AS source_column
    ON source_column.attrelid = constraint_info.conrelid
    AND source_column.attnum = constraint_info.conkey[1]
  JOIN pg_attribute AS target_column
    ON target_column.attrelid = constraint_info.confrelid
    AND target_column.attnum = constraint_info.confkey[1]
  WHERE constraint_info.contype = 'f'
    AND constraint_info.conrelid = '"oauthClientResource"'::regclass
    AND constraint_info.confrelid = '"oauthResource"'::regclass
    AND source_column.attname = 'resourceId'
    AND target_column.attname = 'id';

  IF legacy_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE "oauthClientResource" DROP CONSTRAINT %I', legacy_constraint);
    UPDATE "oauthClientResource" AS link
    SET "resourceId" = resource.identifier
    FROM "oauthResource" AS resource
    WHERE link."resourceId" = resource.id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint AS constraint_info
    JOIN pg_attribute AS source_column
      ON source_column.attrelid = constraint_info.conrelid
      AND source_column.attnum = constraint_info.conkey[1]
    JOIN pg_attribute AS target_column
      ON target_column.attrelid = constraint_info.confrelid
      AND target_column.attnum = constraint_info.confkey[1]
    WHERE constraint_info.contype = 'f'
      AND constraint_info.conrelid = '"oauthClientResource"'::regclass
      AND constraint_info.confrelid = '"oauthResource"'::regclass
      AND source_column.attname = 'resourceId'
      AND target_column.attname = 'identifier'
  ) THEN
    ALTER TABLE "oauthClientResource"
      ADD CONSTRAINT oauth_client_resource_identifier_fkey
      FOREIGN KEY ("resourceId") REFERENCES "oauthResource"(identifier) ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
-- The installed SQL adapter serializes string[] fields as JSON, even on
-- PostgreSQL. Preserve every element while replacing legacy native arrays.
DO $$
DECLARE
  array_column record;
BEGIN
  FOR array_column IN
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type = 'ARRAY'
      AND table_name IN ('oauthClient', 'oauthResource', 'oauthRefreshToken', 'oauthAccessToken', 'oauthConsent')
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP DEFAULT', array_column.table_name, array_column.column_name);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I TYPE jsonb USING to_jsonb(%I)',
      array_column.table_name, array_column.column_name, array_column.column_name);
  END LOOP;
  ALTER TABLE "oauthClient" ALTER COLUMN "clientCredentialsScopes" SET DEFAULT '[]'::jsonb;
END $$;
