ALTER TABLE agent_run_activities
  DROP CONSTRAINT IF EXISTS agent_run_activities_visibility_check;
--> statement-breakpoint
ALTER TABLE agent_run_activities
  ADD CONSTRAINT agent_run_activities_visibility_check
  CHECK (visibility IN ('internal', 'timeline', 'details'));
