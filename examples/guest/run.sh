#!/usr/bin/env bash
# A foreground, disposable trial. Keep the deployment and development stacks untouched.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
if (( $# > 1 )) || [[ -n ${1:-} && $1 != --verify ]]; then
  echo 'Usage: bash examples/guest/run.sh [--verify]' >&2
  exit 2
fi
revision=$(<release/core-revision)
[[ $revision =~ ^[0-9a-f]{40}$ ]] || exit 1
readonly revision
export TRIAL_PORT="${TRIAL_PORT:-5297}"
if [[ ! $TRIAL_PORT =~ ^[1-9][0-9]{3,4}$ ]] || (( TRIAL_PORT < 1024 || TRIAL_PORT > 65535 )); then
  echo 'Choose a loopback port between 1024 and 65535.' >&2
  exit 2
fi
docker compose version >/dev/null
if [[ ${1:-} == --verify ]]; then command -v node >/dev/null; fi
project="beanpilot-trial-$(openssl rand -hex 8)"
work=$(mktemp -d)
export TRIAL_CORE="$work/core"
compose=(docker compose --env-file /dev/null -p "$project" -f examples/guest/compose.yml)
started=false
cleanup() {
  if $started; then
    "${compose[@]}" down --timeout 5 --volumes --rmi local || echo "Check remaining project $project" >&2
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$TRIAL_CORE"
# Both paths export the pinned commit, ignoring any changes or untracked files.
source_repo="${BEANPILOT_CORE_SOURCE:-}"
if [[ -z "$source_repo" ]]; then
  source_repo="$work/source"
  git init -q "$source_repo"
  GIT_TERMINAL_PROMPT=0 git -C "$source_repo" -c credential.helper= fetch -q --depth=1 \
    https://github.com/beanpilot-dev/bean-agent-core.git "$revision"
fi
git -C "$source_repo" archive "$revision" Dockerfile pyproject.toml uv.lock src | tar -xf - -C "$TRIAL_CORE"
export TRIAL_DB TRIAL_AUTH
TRIAL_DB=$(openssl rand -hex 24)
TRIAL_AUTH=$(openssl rand -hex 32)
started=true
"${compose[@]}" build
"${compose[@]}" up -d --wait --wait-timeout 90 db
"${compose[@]}" run --rm --no-deps srv node dist/db/migrate.js
"${compose[@]}" up -d --wait --wait-timeout 120
origin="http://127.0.0.1:$TRIAL_PORT"
if [[ ${1:-} == --verify ]]; then
  "${compose[@]}" exec -T -e BEANPILOT_DEMO=0 srv node --input-type=module -e '
    import assert from "node:assert/strict";
    import { verifyDeploymentDatabase } from "./dist/db/standalone.js";
    import { closePool } from "./dist/db/pool.js";
    try { await assert.rejects(verifyDeploymentDatabase(), /deployment mode/); }
    finally { await closePool(); }
  '
  DEMO_TEST_ORIGIN="$origin" DEMO_TEST_API="$origin/demo/api" DEMO_TEST_FIXTURE=1 \
    node --experimental-strip-types srv/scripts/verify-demo.ts
else
  printf '\nOpen %s/demo/\nSynthetic data and local canned responses only. Press Ctrl+C to clean up.\n' "$origin"
  while sleep 2; do
    count=$("${compose[@]}" ps --status running -q | wc -l)
    if (( count != 4 )); then echo 'A trial service stopped.' >&2; exit 1; fi
  done
fi
