-- Repository-bound MCP credentials are independent from conversations and
-- remain revocable when a GitHub installation or ledger configuration changes.
CREATE TABLE IF NOT EXISTS mcp_connections (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  repository_id text NOT NULL REFERENCES github_repositories(id) ON DELETE CASCADE,
  branch text NOT NULL,
  config_revision text NOT NULL,
  resource text NOT NULL UNIQUE,
  label text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  revoked_at timestamptz,
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections(user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_workspace ON mcp_connections(workspace_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_repository ON mcp_connections(repository_id);
CREATE TABLE IF NOT EXISTS mcp_developer_tokens (
  id text PRIMARY KEY,
  connection_id text NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  scopes text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_mcp_developer_tokens_connection ON mcp_developer_tokens(connection_id);
--> statement-breakpoint
-- Better Auth OAuth provider schema (1.7.x), required by the official MCP plugin.
CREATE TABLE IF NOT EXISTS oauth_client (
  id text PRIMARY KEY, client_id text NOT NULL UNIQUE, client_secret text,
  client_discovery_id text, disabled boolean DEFAULT false, skip_consent boolean,
  enable_end_session boolean, subject_type text, scopes text[], client_credentials_scopes text[] DEFAULT '{}',
  user_id text REFERENCES "user"(id), created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW(),
  name text, uri text, icon text, contacts text[], tos text, policy text, software_id text, software_version text,
  software_statement text, redirect_uris text[] NOT NULL, post_logout_redirect_uris text[], backchannel_logout_uri text,
  backchannel_logout_session_required boolean, token_endpoint_auth_method text, application_type text,
  jwks text, jwks_uri text, grant_types text[], response_types text[], require_pkce boolean,
  dpop_bound_access_tokens boolean NOT NULL DEFAULT false, reference_id text, metadata jsonb
);
CREATE INDEX IF NOT EXISTS idx_oauth_client_user_id ON oauth_client(user_id);
CREATE TABLE IF NOT EXISTS oauth_resource (
  id text PRIMARY KEY, identifier text NOT NULL UNIQUE, name text NOT NULL, access_token_ttl integer,
  refresh_token_ttl integer, signing_algorithm text, signing_key_id text, allowed_scopes text[], custom_claims jsonb,
  dpop_bound_access_tokens_required boolean NOT NULL DEFAULT false, disabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW(), policy_version integer NOT NULL DEFAULT 1, metadata jsonb
);
CREATE TABLE IF NOT EXISTS oauth_client_resource (
  client_id text NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE,
  resource_id text NOT NULL REFERENCES oauth_resource(id) ON DELETE CASCADE,
  metadata jsonb, created_at timestamptz NOT NULL DEFAULT NOW(), PRIMARY KEY (client_id, resource_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_client_resource_client ON oauth_client_resource(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_client_resource_resource ON oauth_client_resource(resource_id);
CREATE TABLE IF NOT EXISTS oauth_refresh_token (
  id text PRIMARY KEY, token text NOT NULL UNIQUE, client_id text NOT NULL REFERENCES oauth_client(client_id), session_id text REFERENCES session(id) ON DELETE SET NULL,
  user_id text NOT NULL REFERENCES "user"(id), reference_id text, authorization_code_id text, resources text[], requested_user_info_claims text[],
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(), revoked timestamptz, rotated_at timestamptz,
  rotation_replay_response text, rotation_replay_expires_at timestamptz, auth_time timestamptz, confirmation jsonb, scopes text[] NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_client ON oauth_refresh_token(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_user ON oauth_refresh_token(user_id);
CREATE TABLE IF NOT EXISTS oauth_access_token (
  id text PRIMARY KEY, token text NOT NULL UNIQUE, client_id text NOT NULL REFERENCES oauth_client(client_id), session_id text REFERENCES session(id) ON DELETE SET NULL,
  user_id text REFERENCES "user"(id), reference_id text, authorization_code_id text, resources text[], requested_user_info_claims text[], refresh_id text REFERENCES oauth_refresh_token(id),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(), revoked timestamptz, confirmation jsonb, scopes text[] NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_access_client ON oauth_access_token(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_access_user ON oauth_access_token(user_id);
CREATE TABLE IF NOT EXISTS oauth_consent (
  id text PRIMARY KEY, client_id text NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE, user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  reference_id text, resources text[], requested_user_info_claims text[], scopes text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_oauth_consent_client ON oauth_consent(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_consent_user ON oauth_consent(user_id);
CREATE TABLE IF NOT EXISTS oauth_client_assertion (
  id text PRIMARY KEY, expires_at timestamptz NOT NULL
);
--> statement-breakpoint
-- Better Auth model names/fields are camel-cased in this repository's adapter.
ALTER TABLE oauth_client RENAME TO "oauthClient";
ALTER TABLE "oauthClient" RENAME COLUMN client_id TO "clientId";
ALTER TABLE "oauthClient" RENAME COLUMN client_secret TO "clientSecret";
ALTER TABLE "oauthClient" RENAME COLUMN client_discovery_id TO "clientDiscoveryId";
ALTER TABLE "oauthClient" RENAME COLUMN skip_consent TO "skipConsent";
ALTER TABLE "oauthClient" RENAME COLUMN enable_end_session TO "enableEndSession";
ALTER TABLE "oauthClient" RENAME COLUMN subject_type TO "subjectType";
ALTER TABLE "oauthClient" RENAME COLUMN client_credentials_scopes TO "clientCredentialsScopes";
ALTER TABLE "oauthClient" RENAME COLUMN user_id TO "userId";
ALTER TABLE "oauthClient" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE "oauthClient" RENAME COLUMN updated_at TO "updatedAt";
ALTER TABLE "oauthClient" RENAME COLUMN redirect_uris TO "redirectUris";
ALTER TABLE "oauthClient" RENAME COLUMN post_logout_redirect_uris TO "postLogoutRedirectUris";
ALTER TABLE "oauthClient" RENAME COLUMN backchannel_logout_uri TO "backchannelLogoutUri";
ALTER TABLE "oauthClient" RENAME COLUMN backchannel_logout_session_required TO "backchannelLogoutSessionRequired";
ALTER TABLE "oauthClient" RENAME COLUMN token_endpoint_auth_method TO "tokenEndpointAuthMethod";
ALTER TABLE "oauthClient" RENAME COLUMN application_type TO "applicationType";
ALTER TABLE "oauthClient" RENAME COLUMN software_id TO "softwareId";
ALTER TABLE "oauthClient" RENAME COLUMN software_version TO "softwareVersion";
ALTER TABLE "oauthClient" RENAME COLUMN software_statement TO "softwareStatement";
ALTER TABLE "oauthClient" RENAME COLUMN jwks_uri TO "jwksUri";
ALTER TABLE "oauthClient" RENAME COLUMN grant_types TO "grantTypes";
ALTER TABLE "oauthClient" RENAME COLUMN response_types TO "responseTypes";
ALTER TABLE "oauthClient" RENAME COLUMN require_pkce TO "requirePKCE";
ALTER TABLE "oauthClient" RENAME COLUMN dpop_bound_access_tokens TO "dpopBoundAccessTokens";
ALTER TABLE "oauthClient" RENAME COLUMN reference_id TO "referenceId";
ALTER TABLE oauth_resource RENAME TO "oauthResource";
ALTER TABLE "oauthResource" RENAME COLUMN access_token_ttl TO "accessTokenTtl";
ALTER TABLE "oauthResource" RENAME COLUMN refresh_token_ttl TO "refreshTokenTtl";
ALTER TABLE "oauthResource" RENAME COLUMN signing_algorithm TO "signingAlgorithm";
ALTER TABLE "oauthResource" RENAME COLUMN signing_key_id TO "signingKeyId";
ALTER TABLE "oauthResource" RENAME COLUMN allowed_scopes TO "allowedScopes";
ALTER TABLE "oauthResource" RENAME COLUMN custom_claims TO "customClaims";
ALTER TABLE "oauthResource" RENAME COLUMN dpop_bound_access_tokens_required TO "dpopBoundAccessTokensRequired";
ALTER TABLE "oauthResource" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE "oauthResource" RENAME COLUMN updated_at TO "updatedAt";
ALTER TABLE "oauthResource" RENAME COLUMN policy_version TO "policyVersion";
ALTER TABLE oauth_client_resource RENAME TO "oauthClientResource";
ALTER TABLE "oauthClientResource" RENAME COLUMN client_id TO "clientId";
ALTER TABLE "oauthClientResource" RENAME COLUMN resource_id TO "resourceId";
ALTER TABLE "oauthClientResource" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE oauth_refresh_token RENAME TO "oauthRefreshToken";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN client_id TO "clientId";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN session_id TO "sessionId";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN user_id TO "userId";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN reference_id TO "referenceId";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN authorization_code_id TO "authorizationCodeId";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN requested_user_info_claims TO "requestedUserInfoClaims";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN expires_at TO "expiresAt";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN rotated_at TO "rotatedAt";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN rotation_replay_response TO "rotationReplayResponse";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN rotation_replay_expires_at TO "rotationReplayExpiresAt";
ALTER TABLE "oauthRefreshToken" RENAME COLUMN auth_time TO "authTime";
ALTER TABLE oauth_access_token RENAME TO "oauthAccessToken";
ALTER TABLE "oauthAccessToken" RENAME COLUMN client_id TO "clientId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN session_id TO "sessionId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN user_id TO "userId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN reference_id TO "referenceId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN authorization_code_id TO "authorizationCodeId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN requested_user_info_claims TO "requestedUserInfoClaims";
ALTER TABLE "oauthAccessToken" RENAME COLUMN refresh_id TO "refreshId";
ALTER TABLE "oauthAccessToken" RENAME COLUMN expires_at TO "expiresAt";
ALTER TABLE "oauthAccessToken" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE oauth_consent RENAME TO "oauthConsent";
ALTER TABLE "oauthConsent" RENAME COLUMN client_id TO "clientId";
ALTER TABLE "oauthConsent" RENAME COLUMN user_id TO "userId";
ALTER TABLE "oauthConsent" RENAME COLUMN reference_id TO "referenceId";
ALTER TABLE "oauthConsent" RENAME COLUMN requested_user_info_claims TO "requestedUserInfoClaims";
ALTER TABLE "oauthConsent" RENAME COLUMN created_at TO "createdAt";
ALTER TABLE "oauthConsent" RENAME COLUMN updated_at TO "updatedAt";
ALTER TABLE oauth_client_assertion RENAME TO "oauthClientAssertion";
ALTER TABLE "oauthClientAssertion" RENAME COLUMN expires_at TO "expiresAt";
