-- Leave earlier proposals unverified. The bindings are minted at prepare time,
-- never reconstructed from the current repository or unsealed during a migration.
ALTER TABLE pending_actions
  -- NULL includes old claims with no durable indication of whether Core was called.
  ADD COLUMN hosted_dispatch_state text CHECK (hosted_dispatch_state IN ('reserved','sent')),
  -- Cleared in the same transaction that materializes the public outcome.
  ADD COLUMN receipt_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN review_management_id text,
  ADD COLUMN review_kind text,
  ADD COLUMN review_counts integer[];
--> statement-breakpoint
CREATE INDEX idx_pending_actions_receipt ON pending_actions(resolved_at, id) WHERE receipt_pending;
--> statement-breakpoint
ALTER TABLE mcp_proposals
  ADD COLUMN review_management_id text,
  ADD COLUMN review_kind text,
  ADD COLUMN review_counts integer[],
  ADD COLUMN review_issuer text;
--> statement-breakpoint
-- Chat orchestration belongs to the original run. Do not infer instructions
-- from a signed ledger proposal, historical free text, or an MCP request.
ALTER TABLE agent_runs ADD COLUMN after_publication text
  CONSTRAINT agent_runs_after_publication_check CHECK (after_publication IN ('finished_on_publication','remaining_work'));
--> statement-breakpoint
CREATE UNIQUE INDEX idx_agent_runs_post_publication ON agent_runs(triggering_action_id)
  WHERE agent_version='srv-post-publication';
--> statement-breakpoint
CREATE INDEX idx_agent_runs_post_queue ON agent_runs(created_at)
  WHERE agent_version='srv-post-publication' AND status IN ('queued','running');
