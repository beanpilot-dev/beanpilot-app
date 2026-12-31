#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
./node_modules/.bin/tsc --noEmit --strict --target ES2022 --module ESNext --resolveJsonModule \
  --moduleResolution bundler --esModuleInterop --skipLibCheck scripts/verify-mcp-postgres.ts scripts/verify-mcp-cloud-setup.ts \
  scripts/verify-ephemeral-storage.ts scripts/verify-standalone-owner.ts scripts/verify-personal-models.ts \
  scripts/verify-postgres-fixture.ts scripts/test-mcp-connection-management.ts scripts/test-mcp-proposal-lifecycle.ts \
  scripts/verify-standalone-mcp.ts scripts/verify-standalone-retention.ts scripts/verify-shared-ledger-runtime.ts \
  scripts/verify-hosted-conversations.ts scripts/verify-hosted-access.ts \
  scripts/verify-approval-inbox.ts scripts/verify-approval-followups.ts \
  scripts/verify-github-reconnect.ts scripts/verify-onboarding-oauth-invite.ts \
  scripts/test-github-health-recovery.ts scripts/test-workspace-activity.ts scripts/verify-github-webhooks.ts
bash scripts/test-docker-fixture.sh
./node_modules/.bin/tsx scripts/verify-postgres-fixture.ts
BEANPILOT_DEMO=1 ./node_modules/.bin/tsx scripts/verify-ephemeral-storage.ts

# A new loopback-only PostgreSQL container; never uses application credentials.
fixture_name="beanpilot-mcp-schema-${RANDOM}-$$"
fixture_password="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
source scripts/docker-fixture.sh
POSTGRES_PASSWORD="$fixture_password" start_fixture --name "$fixture_name" \
  -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:16
fixture_ready=false
for attempt in {1..30}; do
  if docker exec "$fixture_id" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    fixture_ready=true
    break
  fi
  sleep 1
done
if [[ "$fixture_ready" != true ]]; then
  echo 'Disposable PostgreSQL did not become ready' >&2
  exit 1
fi
fixture_port="$(docker port "$fixture_id" 5432/tcp)"
export MCP_SCHEMA_TEST_ADMIN_URL="postgresql://postgres:${fixture_password}@${fixture_port}/postgres"
./node_modules/.bin/tsx scripts/verify-scoped-token-cache.ts
./node_modules/.bin/tsx scripts/verify-mcp-postgres.ts fresh
./node_modules/.bin/tsx scripts/verify-mcp-postgres.ts upgrade
PERSONAL_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:personal-models
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:standalone-owner
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:standalone-mcp
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" STANDALONE_TEST_CONTAINER="$fixture_name" npm run verify:standalone-retention
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:approval-inbox
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:approval-followups
GITHUB_HEALTH_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-github-health-recovery.ts
MCP_CONNECTION_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-mcp-connection-management.ts
MCP_PROPOSAL_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-mcp-proposal-lifecycle.ts
FIXED_COST_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" ./node_modules/.bin/tsx scripts/verify-fixed-preparation-postgres.ts
GITHUB_RECONNECT_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:github-reconnect
GITHUB_WEBHOOK_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" ./node_modules/.bin/tsx scripts/verify-github-webhooks.ts
WORKSPACE_ACTIVITY_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run test:workspace-activity
./node_modules/.bin/tsx scripts/verify-mcp-cloud-setup.ts

# Exercise chat recovery on the schema produced by the release migrations.
export DATABASE_URL="$MCP_SCHEMA_TEST_ADMIN_URL"
export FRONTEND_URL="http://localhost:3000" BETTER_AUTH_URL="http://localhost:3000" MCP_PUBLIC_BASE_URL="http://localhost:3000/api/mcp"
npm run db:migrate
npm run verify:onboarding-oauth-invite
npm run verify:conversation-persistence-schema
npm run verify:conversation-runtime-persistence
npm run verify:chat-request-service
npm run verify:pending-action-application-service
