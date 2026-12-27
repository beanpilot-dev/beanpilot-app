-- Keep OAuth resource policy and token state aligned with immutable MCP
-- connection bindings. This is additive and safe to rerun through Drizzle's
-- migration journal.

-- Existing active resources gain the protocol scopes required for a refresh
-- token to rotate. Better Auth filters identity scopes from RFC 9728 metadata;
-- retaining them here is necessary for the authorization-server contract.
UPDATE "oauthResource" AS resource
SET "allowedScopes" = ARRAY(
  SELECT DISTINCT unnest(
    COALESCE(resource."allowedScopes", ARRAY[]::text[])
    || ARRAY['openid', 'profile', 'email', 'offline_access', 'ledger:read', 'ledger:propose', 'ledger:execute']::text[]
  )
),
"updatedAt" = NOW()
FROM mcp_connections AS connection
WHERE resource."identifier" = connection.resource
  AND connection.status = 'active';

-- Revoked connections must not be able to mint new tokens or refresh an old
-- family. Existing JWT access tokens are also marked revoked for introspection
-- and operational consistency; the resource resolver still rejects their
-- audience if a resource row is missing.
UPDATE "oauthResource" AS resource
SET "disabled" = TRUE, "updatedAt" = NOW()
FROM mcp_connections AS connection
WHERE resource."identifier" = connection.resource
  AND connection.status = 'revoked';

UPDATE "oauthRefreshToken" AS token
SET "revoked" = NOW()
WHERE token."revoked" IS NULL
  AND token."resources" && ARRAY(
    SELECT connection.resource FROM mcp_connections AS connection WHERE connection.status = 'revoked'
  )::text[];

UPDATE "oauthAccessToken" AS token
SET "revoked" = NOW()
WHERE token."revoked" IS NULL
  AND token."resources" && ARRAY(
    SELECT connection.resource FROM mcp_connections AS connection WHERE connection.status = 'revoked'
  )::text[];
