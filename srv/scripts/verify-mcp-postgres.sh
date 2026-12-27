#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
./node_modules/.bin/tsc --noEmit --strict --target ES2022 --module ES2022 \
  --moduleResolution bundler --esModuleInterop --skipLibCheck scripts/verify-mcp-postgres.ts scripts/verify-mcp-cloud-setup.ts \
  scripts/verify-ephemeral-storage.ts scripts/verify-standalone-owner.ts scripts/verify-personal-models.ts \
  scripts/verify-standalone-mcp.ts scripts/verify-standalone-retention.ts
BEANPILOT_DEMO=1 ./node_modules/.bin/tsx scripts/verify-ephemeral-storage.ts

# A new loopback-only PostgreSQL container; never uses application credentials.
fixture_name="beanpilot-mcp-schema-${RANDOM}-$$"
fixture_password="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')"
trap 'docker rm -f "$fixture_name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$fixture_name" -p 127.0.0.1::5432 \
  -e POSTGRES_PASSWORD="$fixture_password" postgres:16 >/dev/null
fixture_ready=false
for attempt in {1..30}; do
  if docker exec "$fixture_name" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    fixture_ready=true
    break
  fi
  sleep 1
done
if [[ "$fixture_ready" != true ]]; then
  echo 'Disposable PostgreSQL did not become ready' >&2
  exit 1
fi
fixture_port="$(docker port "$fixture_name" 5432/tcp)"
export MCP_SCHEMA_TEST_ADMIN_URL="postgresql://postgres:${fixture_password}@${fixture_port}/postgres"
./node_modules/.bin/tsx scripts/verify-mcp-postgres.ts fresh
./node_modules/.bin/tsx scripts/verify-mcp-postgres.ts upgrade
PERSONAL_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:personal-models
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:standalone-owner
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" npm run verify:standalone-mcp
STANDALONE_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" STANDALONE_TEST_CONTAINER="$fixture_name" npm run verify:standalone-retention
GITHUB_HEALTH_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-github-health-recovery.ts
MCP_CONNECTION_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-mcp-connection-management.ts
MCP_PROPOSAL_TEST_ADMIN_URL="$MCP_SCHEMA_TEST_ADMIN_URL" \
  ./node_modules/.bin/tsx scripts/test-mcp-proposal-lifecycle.ts
./node_modules/.bin/tsx scripts/verify-mcp-cloud-setup.ts

# Reuse this job's disposable server only. Check recovery on both sides of
# retirement, including a startup schema check after the rollback window.
export DATABASE_URL="$MCP_SCHEMA_TEST_ADMIN_URL"
npm run db:migrate
npm run verify:conversation-persistence-schema
npm run verify:conversation-runtime-persistence
docker exec "$fixture_name" psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'DROP TABLE public.history RESTRICT'
npm run db:migrate
npm run verify:conversation-runtime-persistence
npm run verify:chat-request-service
npm run verify:pending-action-application-service
