#!/usr/bin/env bash
set -euo pipefail
umask 077
readonly revision=fcb288a51b6db35ed558cd215922a7d794b0c157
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
# Prevent exported developer settings from overriding the installation.
unset COMPOSE_PROJECT_NAME PORT APP_HOST PUBLIC_ORIGIN CORE_BUILD_DIR DB_SUFFIX \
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
if [[ ${1:-} == build ]]; then
  work=$(mktemp -d)
  trap 'rm -rf -- "$work"' EXIT
  export CORE_BUILD_DIR="$work/core"
  mkdir "$CORE_BUILD_DIR"
  source_repo=${BEANPILOT_CORE_SOURCE:-}
  if [[ -z $source_repo ]]; then
    source_repo="$work/source"
    git init -q "$source_repo"
    GIT_TERMINAL_PROMPT=0 git -C "$source_repo" -c credential.helper= fetch -q --depth=1 \
      https://github.com/beanpilot-dev/bean-agent-core.git "$revision" ||
      fail 'Cannot fetch the pinned release. Set BEANPILOT_CORE_SOURCE to a local clone containing it.'
  fi
  # COPY runs as root. The non-root runtime needs to read and traverse src/.
  git -C "$source_repo" archive "$revision" Dockerfile pyproject.toml uv.lock src |
    (umask 022; tar -xf - -C "$CORE_BUILD_DIR")
fi
"${compose[@]}" "$@"
