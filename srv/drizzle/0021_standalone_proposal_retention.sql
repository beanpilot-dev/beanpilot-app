-- Preserve the existing lifecycle and all hosted records. A standalone row
-- may hold binding metadata and digests, never a serialized review or action.
ALTER TABLE "mcp_proposals"
  ADD COLUMN "payload_storage" text NOT NULL DEFAULT 'hosted',
  ADD CONSTRAINT "mcp_proposals_payload_storage_check"
    CHECK ("payload_storage" = 'hosted' OR
      ("payload_storage" = 'memory' AND "encrypted_payload" IS NULL));
