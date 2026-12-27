-- A fresh opaque version on every save prevents deleted credentials from
-- being resurrected by a late update. The envelope contains only ciphertext.
CREATE TABLE "personal_model_credentials" (
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL,
  "binding_id" text NOT NULL,
  "provider" text NOT NULL,
  "model" text NOT NULL,
  "version" text NOT NULL UNIQUE,
  "envelope" bytea NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  PRIMARY KEY ("workspace_id", "user_id"),
  CONSTRAINT "personal_model_owner_fk" FOREIGN KEY ("workspace_id", "user_id")
    REFERENCES "workspace_members" ("workspace_id", "user_id") ON DELETE CASCADE
);
