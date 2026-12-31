-- Earlier conversations lack evidence of the original repository, branch and
-- layout. Keep their bodies intact and leave the binding unknown.
ALTER TABLE conversations ADD COLUMN hosted_binding_id text
  CONSTRAINT conversations_hosted_binding_check
  CHECK (hosted_binding_id IS NULL OR (
    workspace_id IS NOT NULL AND standalone_binding_id IS NULL
    AND hosted_binding_id ~ '^[0-9a-f]{64}$'
  ));
