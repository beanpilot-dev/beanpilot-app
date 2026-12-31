#!/usr/bin/env bash
# Run from a built SaaS checkout. Never source the development environment.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
srv="$(cd "$here/../.." && pwd)"
# The previous baseline predates native change sets and the management grant.
# Pin the image config produced by Core build 52424022978, including the rootfs
# layer hashes. Never substitute a mutable tag for the verified content.
baseline=ghcr.io/beanpilot-dev/beanpilot-agent-core:sha-9e60d8e5d6c03b94b04f7ff593972d138ae2d2fc
config_id=sha256:29034ace033a1a97d0bbe548f7a19e650ebd0eb78634818f6720f182cf2c97fe
verified_id="$config_id"
base="${CHAT_PREVIEW_IMAGE:-$baseline}"
apply="${CHAT_APPLY_IMAGE:-$base}"
fixture="$(mktemp -d)"
cd "$fixture"
containers=()
cleanup() {
  for id in "${containers[@]}"; do docker rm -f "$id" >/dev/null 2>&1 || true; done
  rm -rf -- "$fixture"
}
trap cleanup EXIT
umask 077
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
models="${CHAT_TEST_MODELS:-0}"
guide_only="${CHAT_TEST_GUIDE_ONLY:-0}"
[[ "$guide_only" == 0 || "$guide_only" == 1 ]] || { echo "Invalid CHAT_TEST_GUIDE_ONLY" >&2; exit 1; }
if [[ "$guide_only" == 1 ]]; then models=1; fi
[[ "$models" == 0 || "$models" == 1 ]] || { echo "Invalid CHAT_TEST_MODELS" >&2; exit 1; }
git init -q --initial-branch=main seed
mkdir -p seed/data/agent_inc
printf '%s\n' 'option "operating_currency" "USD"' 'include "agent_inc/main.beancount"' >seed/data/main.beancount
printf '%s\n' '; Agent sidecar - auto-managed' '2020-01-01 open Assets:Demo USD' '2020-01-01 open Expenses:Demo USD' >seed/data/agent_inc/main.beancount
if [[ "$models" == 1 ]]; then
  mkdir relay
  : >relay/builtin
  cp "$here/../fixtures/guide-drafts.json" relay/
  before="$(node -p 'require("./relay/guide-drafts.json").core_event.change.before')"
  printf '%s\n' '<!-- BeanPilot guide v1 -->' '# Notes' "- $before" '## Exceptions' '- Keep this unchanged.' >seed/data/agent_inc/LEDGER.md
fi
git -C seed add data
git -C seed -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm seed
git clone -q --bare seed remote.git
cp "$here/model.py" .
ln -s "$srv/drizzle" drizzle

password="$(node -p 'crypto.randomBytes(32).toString("hex")')"
db="$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$password" postgres:16)"
containers+=("$db")
database="postgresql://postgres:$password@$(docker port "$db" 5432/tcp)/postgres"
runtime_secret="$(node -p 'crypto.randomBytes(32).toString("hex")')"
model_env=(-e LEDGER_RUNTIME_SECRET="$runtime_secret")
if [[ "$models" == 1 ]]; then
  # Connect the preview container to the test relay through a private socket.
  # The socket directory contains neither the backing key nor database secrets.
  cp "$here/relay-bridge.py" relay/
  node -e 'require("node:fs").writeFileSync("master",crypto.randomBytes(32))'
  model_env+=(-e CHAT_TEST_MODELS=1 -e AGENT_MODEL_RELAY_URL=http://127.0.0.1:9011/v1
    -v "$fixture/relay:/relay:z")
fi
start_agent() {
  local image="$1" role="$2" id url
  if ! docker image inspect "$image" >/dev/null 2>&1; then docker pull "$image" >/dev/null; fi
  image="$(docker image inspect --format '{{.Id}}' "$image")"
  if [[ "$1" == "$baseline" && "$image" != "$verified_id" ]]; then
    # Containerd stores may report the manifest ID as .Id. Check the
    # referenced image config in the local archive before running it.
    docker image save "$image" | tar -xOf - manifest.json | node -e '
      const entries = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
      const hash = process.argv[1].slice(7)
      if (entries.length !== 1 || ![hash + ".json", "blobs/sha256/" + hash].includes(entries[0].Config)) {
        throw new Error("Unexpected Core image config")
      }' "$config_id"
    verified_id="$image"
  fi
  printf '%s image %s\n' "$role" "$image"
  id="$(docker run -d -p 127.0.0.1::8000 --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e AGENT_MODE=local -e LOCAL_REPO_URL=/fixture.git \
    -e OPENAI_BASE_URL=http://127.0.0.1:8765/v1 -e LANGFUSE_ENABLED=false \
    -e WORKSPACE_READ_FRESHNESS_SECONDS=0 "${model_env[@]}" \
    -v "$fixture/remote.git:/fixture.git:z" -v "$fixture/model.py:/model.py:ro,z" \
    --entrypoint /bin/sh "$image" -ec '
      if [ -f /relay/relay-bridge.py ]; then /app/.venv/bin/python /relay/relay-bridge.py & fi
      /app/.venv/bin/python /model.py &
      exec /app/.venv/bin/python -m agent_core.main --host 0.0.0.0 --port 8000')"
  containers+=("$id")
  url="http://$(docker port "$id" 8000/tcp)"
  for attempt in {1..60}; do
    if curl --silent --max-time 1 --fail "$url/health" >/dev/null; then
      printf -v "$role" '%s' "$url"
      return
    fi
    sleep 1
  done
  echo "Agent fixture unavailable" >&2
  exit 1
}
start_agent "$base" PREVIEW_URL
if [[ "$models" == 1 ]]; then
  APPLY_URL="$PREVIEW_URL"
else
  start_agent "$apply" APPLY_URL
fi
docker exec "$db" pg_isready -U postgres >/dev/null
# The combined model and guide journeys exercise more than 20 chat requests
# (including deliberate refusals) for one synthetic owner in under a minute.
fixture_rate=()
if [[ "$models" == 1 ]]; then fixture_rate+=(RATE_LIMIT_CHAT_MAX=32); fi
env -i PATH="$PATH" HOME="$HOME" DATABASE_URL="$database" OPENAI_API_KEY=synthetic \
  "${fixture_rate[@]}" \
  BETTER_AUTH_SECRET="$(node -p 'crypto.randomBytes(32).toString("hex")')" \
  BEANPILOT_PERSONAL_MODELS="$models" LEDGER_RUNTIME_SECRET="${runtime_secret:-}" \
  CHAT_TEST_GUIDE_ONLY="$guide_only" \
  CHAT_TEST_TOOL_DETAILS="${CHAT_TEST_TOOL_DETAILS:-0}" \
  CHAT_TEST_FOLLOWUPS="${CHAT_TEST_FOLLOWUPS:-0}" \
  BEANPILOT_MODEL_KEY_FILE="$fixture/master" ENABLE_CHAT_ATTACHMENTS="$([[ $models == 1 ]] && echo true || echo false)" \
  CHAT_TEST_SCREENSHOTS="${CHAT_TEST_SCREENSHOTS:-}" \
  CHAT_TEST_PROVIDER_STALL="${CHAT_TEST_PROVIDER_STALL:-0}" \
  CHAT_TEST_PROVIDER_HEARTBEAT="${CHAT_TEST_PROVIDER_HEARTBEAT:-0}" \
  LLM_MODEL=gpt-4o MCP_ENABLED=true AGENT_CORE_URL="$PREVIEW_URL" APPLY_URL="$APPLY_URL" NODE_ENV=test \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  node --experimental-test-module-mocks "$here/replay.mjs"
