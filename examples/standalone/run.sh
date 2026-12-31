#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export BEANPILOT_HOME="${BEANPILOT_HOME:-$HOME/.beanpilot}"
settings="$BEANPILOT_HOME/.env"
fail() { echo "$1" >&2; exit 1; }

[[ $BEANPILOT_HOME == /* ]] || fail 'Use an absolute BEANPILOT_HOME.'
if [[ ${1:-} == init ]]; then
  [[ $# == 2 && ( $2 == local || $2 == ssh ) ]] || fail 'Usage: run.sh init local|ssh'
  mkdir -p "$BEANPILOT_HOME"
fi
[[ -d $BEANPILOT_HOME && ! -L $BEANPILOT_HOME && -O $BEANPILOT_HOME && $(stat -c %a "$BEANPILOT_HOME") == 700 ]] ||
  fail 'Run init first or choose a private directory you own with mode 0700.'
if [[ ${1:-} == init ]]; then
  tmp=$(mktemp "$BEANPILOT_HOME/.init-XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  {
    cat "$here/config.env.example"
    echo "SOURCE_KIND=$2"
    printf 'COMPOSE_PROJECT_NAME=beanpilot-'
    openssl rand -hex 8
    printf 'STANDALONE_SOURCE_ID='
    cat /proc/sys/kernel/random/uuid
    for name in DB_PASSWORD BETTER_AUTH_SECRET LEDGER_RUNTIME_SECRET; do
      printf '%s=' "$name"
      openssl rand -hex 32
    done
  } > "$tmp"
  ln -T "$tmp" "$settings" || fail 'Cannot initialize. Keep the existing settings.'
  exit
fi

[[ -f $settings && ! -L $settings && -O $settings && $(stat -c %a "$settings") == 600 ]] ||
  fail 'Run init first or check ownership and mode 0600 of the private .env.'
model_key="$BEANPILOT_HOME/model.key"
if [[ ${1:-} == model-key ]]; then
  # Never overwrite an existing deployment key, including a symlink.
  tmp=$(mktemp "$BEANPILOT_HOME/.model-key-XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  openssl rand 32 > "$tmp"
  chmod 400 "$tmp"
  ln -T "$tmp" "$model_key" || fail 'Existing or unavailable model.key. See the rotation procedure.'
  exit
fi
kind=$(sed -n 's/^SOURCE_KIND=//p' "$settings")
[[ $kind == local || $kind == ssh ]] || fail 'Invalid SOURCE_KIND.'
models=$(sed -n 's/^BEANPILOT_PERSONAL_MODELS=//p' "$settings")
[[ -z $models || $models == 0 || $models == 1 ]] || fail 'Invalid BEANPILOT_PERSONAL_MODELS.'
retention=$(sed -n 's/^BEANPILOT_RETAIN_TOOL_DETAILS=//p' "$settings")
[[ -z $retention || $retention == 0 || $retention == 1 ]] || fail 'Invalid BEANPILOT_RETAIN_TOOL_DETAILS.'
mcp=$(sed -n 's/^MCP_ENABLED=//p' "$settings")
[[ -z $mcp || $mcp == true || $mcp == false ]] || fail 'Set MCP_ENABLED to true or false.'
# Prevent exported developer settings from overriding the installation.
unset COMPOSE_PROJECT_NAME PORT APP_HOST PUBLIC_ORIGIN CORE_BUILD_DIR DB_SUFFIX BEANPILOT_MODEL_COMPAT_DOMAINS \
  MCP_ENABLED BEANPILOT_RETAIN_TOOL_DETAILS BEANPILOT_MODEL_PROVIDER BEANPILOT_MODEL_ID BEANPILOT_MODEL_SET_DEFAULT \
  DB_PASSWORD BETTER_AUTH_SECRET LEDGER_RUNTIME_SECRET STANDALONE_SOURCE_ID \
  STANDALONE_BRANCH STANDALONE_ENTRY_PATH STANDALONE_SIDECAR_WRITE_DIR STANDALONE_SSH_URL
export HOST_UID HOST_GID
HOST_UID=$(id -u)
HOST_GID=$(id -g)
# Compose requires file-backed configs when the container root is read-only.
passwd_file="$BEANPILOT_HOME/passwd-$HOST_UID-$HOST_GID"
if [[ $kind == ssh && ! -e $passwd_file ]]; then
  (set -C; printf 'root:x:0:0:root:/root:/bin/sh\nledger:x:%s:%s::/tmp:/bin/false\n' \
    "$HOST_UID" "$HOST_GID" > "$passwd_file")
fi
compose=(docker compose --env-file "$settings" -f "$here/compose.yml" -f "$here/compose.$kind.yml")
if [[ $models == 1 ]]; then
  compose+=(-f "$here/compose.models.yml")
  if [[ -f $model_key && ! -L $model_key && -O $model_key &&
    $(stat -c %a "$model_key") =~ ^[46]00$ && $(stat -c %s "$model_key") == 32 ]]; then
    compose+=(-f "$here/compose.model-key.yml")
  else
    echo 'Personal model dispatch unavailable. Check model.key ownership, size and mode.' >&2
  fi
fi

# The first record selects the locally built images. Retain one prior selection.
# Older installations without a lock keep their existing project image names.
lock="$BEANPILOT_HOME/core.lock"
if [[ ${1:-} == build ]]; then
  exec 9< "$BEANPILOT_HOME"
  flock -n 9 || fail 'Another build owns this installation.'
fi
pins=()
export CORE_IMAGE_TAG=latest
if [[ -e $lock || -L $lock ]]; then
  [[ -f $lock && ! -L $lock && -O $lock && $(stat -c %a "$lock") == 600 ]] ||
    fail 'Check core.lock ownership and mode 0600.'
  mapfile -t pins < "$lock"
  [[ ${#pins[@]} == 1 || ${#pins[@]} == 2 ]] || fail 'Invalid core.lock. Restore the saved lock.'
  for pin in "${pins[@]}"; do
    [[ $pin =~ ^(release|local)\ [0-9a-f]{40}-[0-9a-f]{16}$ ]] ||
      fail 'Invalid core.lock. Restore the saved lock.'
  done
  CORE_IMAGE_TAG=${pins[0]#* }
fi
if [[ ${1:-} != build ]]; then
  # A private CA or custom network overlay must also apply to the import
  # container. Preserve the order of leading Compose file options.
  while [[ ${1:-} == -f && $# -ge 2 ]]; do
    compose+=(-f "$2")
    shift 2
  done
  if [[ ${1:-} == model-import ]]; then
    [[ $# == 1 || ( $# == 2 && $2 == --replace ) ]] || fail 'Usage: run.sh model-import [--replace]'
    [[ $models == 1 ]] || fail 'Enable personal models and start the private model tunnel first.'
    provider_key="$BEANPILOT_HOME/provider.key"
    [[ -f $provider_key && ! -L $provider_key && -O $provider_key && ! $provider_key -ef $model_key &&
      $(stat -c %a "$provider_key") =~ ^[46]00$ ]] || fail 'Use a separate private provider.key with mode 0400 or 0600.'
    terminal=()
    [[ -t 0 ]] || terminal=(-T)
    exec "${compose[@]}" -f "$here/compose.model-import.yml" run --rm --no-deps "${terminal[@]}" srv node dist/db/owner.js "$@"
  fi
  exec "${compose[@]}" "$@"
fi

[[ $# -le 2 ]] || fail 'Usage: run.sh build [--update-core|--rollback-core]'
case ${2:-} in
  '') selected=${pins[0]:-} ;;
  --update-core) selected= ;;
  --rollback-core) selected=${pins[1]:-}; [[ -n $selected ]] || fail 'No previous Core revision.' ;;
  *) fail 'Usage: run.sh build [--update-core|--rollback-core]' ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export CORE_BUILD_DIR="$work/core"
mkdir "$CORE_BUILD_DIR"
source_repo=${BEANPILOT_CORE_SOURCE:-}
source_kind=${selected%% *}
revision=${selected#* }
revision=${revision%%-*}

# Never consult ambient Git credentials, rewrites, replacement refs or hooks.
core_git() {
  env -i PATH="$PATH" HOME="$work" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
    GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=https \
    git -c core.hooksPath=/dev/null -c credential.helper= "$@" 2>/dev/null
}
if [[ -n $source_repo ]]; then
  source_kind=${source_kind:-local}
  ref=${revision:-HEAD}
else
  [[ $source_kind != local ]] || fail 'This lock requires BEANPILOT_CORE_SOURCE with the saved commit.'
  source_kind=release
  source_repo="$work/source"
  core_git init -q "$source_repo" || fail 'Cannot initialize the temporary Core checkout.'
  ref=$revision
  if [[ -z $ref ]]; then
    # target_commitish can name a moving branch. Resolve the published tag itself.
    tag=$(env -i PATH="$PATH" curl -q -fs --max-time 30 --max-filesize 1048576 \
      -H 'Accept: application/vnd.github+json' \
      https://api.github.com/repos/beanpilot-dev/bean-agent-core/releases/latest |
      python3 -I -c '
import json, re, sys
r = json.load(sys.stdin)
if r.get("draft") is not False or r.get("prerelease") is not False:
    sys.exit(1)
if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}", r["tag_name"]):
    sys.exit(1)
print(r["tag_name"])' 2>/dev/null) ||
      fail 'No stable Core release available. Use a matching local BEANPILOT_CORE_SOURCE or retry later.'
    ref="refs/tags/$tag"
    core_git check-ref-format "$ref" || fail 'Invalid Core release tag.'
  fi
  core_git -C "$source_repo" fetch -q --depth=1 --no-tags --no-recurse-submodules \
    https://github.com/beanpilot-dev/bean-agent-core.git "$ref" ||
    fail 'Cannot fetch the selected Core revision. Supply a matching local BEANPILOT_CORE_SOURCE.'
  ref=FETCH_HEAD
fi
resolved=$(core_git -C "$source_repo" rev-parse --verify "$ref^{commit}") ||
  fail 'The selected Core commit is unavailable.'
[[ $resolved =~ ^[0-9a-f]{40}$ && ( -z $revision || $revision == "$resolved" ) ]] ||
  fail 'Core revision mismatch.'

# Check the published contract before invoking Docker. Only the image runs Core.
expected=$(python3 -I -c '
import hashlib, json, sys
data = json.dumps(json.load(sys.stdin), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
print(hashlib.sha256(data.encode("utf-8")).hexdigest())' \
  < "$here/../../srv/src/services/ledger-tools.json" 2>/dev/null) || fail 'Invalid app tool catalog.'
core_git -C "$source_repo" archive "$resolved" Dockerfile pyproject.toml uv.lock src ledger-tools.sha256 |
  (umask 022; tar -xf - -C "$CORE_BUILD_DIR" 2>/dev/null) ||
  fail 'Core lacks the standalone build files or ledger-tools.sha256. Choose a compatible release.'
[[ -z $(find "$CORE_BUILD_DIR" -type l -print -quit) && -f $CORE_BUILD_DIR/Dockerfile &&
   -f $CORE_BUILD_DIR/src/agent_core/services/ledger_tools/catalog.py ]] ||
  fail 'Invalid standalone Core build context.'
printf '%s\n' "$expected" | cmp -s - "$CORE_BUILD_DIR/ledger-tools.sha256" ||
  fail 'Core tool catalog differs from this app. Choose matching source versions.'
cat >> "$CORE_BUILD_DIR/Dockerfile" <<EOF

RUN --network=none actual=\$(/app/.venv/bin/python -m agent_core.services.ledger_tools --sha256) && test "\$actual" = "$expected"
LABEL org.opencontainers.image.revision="$resolved"
EOF
# Never replace part of the active set on a failed rebuild at the same Core SHA.
CORE_IMAGE_TAG="$resolved-$(openssl rand -hex 8)"
# Expose build contexts only during a checked build. A restart cannot
# implicitly rebuild one missing image from a different application checkout.
cat > "$work/build.yml" <<'EOF'
services:
  agent: {build: "${CORE_BUILD_DIR:?}"}
  srv: {build: ../../srv}
  ui: {build: ../../frontend}
EOF
if [[ $models == 1 ]]; then
  # Include only the reviewed provider registry and the tunnel itself.
  export EGRESS_BUILD_DIR="$work/model-egress"
  mkdir "$EGRESS_BUILD_DIR"
  cp "$here/model-egress/Dockerfile" "$here/model-egress/connect.mjs" \
    "$here/../../srv/src/services/model-providers.json" "$EGRESS_BUILD_DIR/"
  echo '  model-egress: {build: "${EGRESS_BUILD_DIR:?}"}' >> "$work/build.yml"
fi
"${compose[@]}" -f "$work/build.yml" build ||
  fail 'Build failed. Check Core catalog verification and image dependencies. The lock is unchanged.'

next=$(mktemp "$BEANPILOT_HOME/.core-XXXXXXXX")
trap 'rm -rf -- "$work"; rm -f -- "$next"' EXIT
printf '%s\n' "$source_kind $CORE_IMAGE_TAG" > "$next"
for pin in "${pins[@]}"; do
  # A regular rebuild retains the previous distinct Core selection for rollback.
  if [[ ${pin%%-*} != "$source_kind $resolved" ]]; then
    printf '%s\n' "$pin" >> "$next"
    break
  fi
done
mv -T "$next" "$lock"
printf 'Built with Core %s\n' "$resolved"
