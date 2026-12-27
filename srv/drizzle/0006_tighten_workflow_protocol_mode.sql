ALTER TABLE workflows DROP CONSTRAINT IF EXISTS workflows_protocol_mode_check;
--> statement-breakpoint
ALTER TABLE workflows ADD CONSTRAINT workflows_protocol_mode_check CHECK (protocol_mode = 'pending_action');
--> statement-breakpoint
