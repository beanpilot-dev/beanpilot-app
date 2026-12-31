#!/usr/bin/env bash
# Executed on each native architecture. Registry credentials are added only after the tests.
set -euo pipefail
: "${GITHUB_SHA:?}" "${VERSION:?}" "${RUNNER_TEMP:?}"
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
dir="$RUNNER_TEMP/product"
mkdir "$dir"
bash release/checkout-core.sh "$dir/core"
core=$(<release/core-revision)
for component in ui srv core; do
  revision=$GITHUB_SHA
  case $component in
    ui) context=frontend ;;
    srv) context=srv ;;
    core) context="$dir/core"; revision=$core ;;
  esac
  docker buildx build --load --provenance=false --tag "beanpilot-test:$component" \
    --label org.opencontainers.image.source=https://github.com/beanpilot-dev/beanpilot-app \
    --label "org.opencontainers.image.version=$VERSION" \
    --label "org.opencontainers.image.revision=$revision" \
    --label "io.beanpilot.component=$component" "$context"
done
test "$(docker run --rm --network none beanpilot-test:core \
  /app/.venv/bin/python -m agent_core.services.ledger_tools --sha256)" = "$(<"$dir/core/ledger-tools.sha256")"
docker run --rm --network none beanpilot-test:ui sh -ec '
  test ! -f /usr/share/nginx/html/demo/index.html
  test ! -f /usr/share/nginx/html/landing/index.html
  test -z "$(find /usr/share/nginx/html -name "*.map" -print -quit)"
'
docker run --rm --network none beanpilot-test:srv sh -ec '
  test ! -d /app/src && test ! -e /app/.env && test ! -d /app/scripts
  test -z "$(find /app/dist -name "*.map" -print -quit)"
  test -x /usr/local/bin/beanpilot
  node --check /app/dist/services/connect.mjs
'
python3 release/product.py local "$VERSION" "$dir"
docker pull postgres:16
python3 release/smoke.py "$dir/compose.yaml"
