-- APPLYING represents an exclusive leased execution claim.  A lease expiration
-- is diagnostic only: it never makes an action eligible for a new publish.
ALTER TABLE pending_actions
  ADD COLUMN claim_attempt integer NOT NULL DEFAULT 0,
  ADD COLUMN lease_expires_at timestamp with time zone,
  ADD COLUMN reconciliation_required_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE pending_actions DROP CONSTRAINT pending_actions_state_check;
--> statement-breakpoint
ALTER TABLE pending_actions
  ADD CONSTRAINT pending_actions_state_check
  CHECK (state IN ('active', 'claimed', 'applying', 'applied', 'discarded', 'superseded', 'expired', 'failed'));
--> statement-breakpoint
-- Existing claims were acquired before the leased protocol.  Preserve them as
-- non-retryable APPLYING work so a later reconciliation slice can diagnose them.
UPDATE pending_actions
SET state = 'applying', reconciliation_required_at = NOW()
WHERE state = 'claimed';
