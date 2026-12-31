#!/usr/bin/env bash
# Materialize the exact public commit, never a downloaded script or a moving ref.
set -euo pipefail
dest=$1
[[ $dest == /* ]] || dest=$PWD/$dest
revision=$(<release/core-revision)
[[ $revision =~ ^[0-9a-f]{40}$ ]]
repo=beanpilot-dev/bean-agent-core
source_dir=$(mktemp -d)
trap 'rm -rf -- "$source_dir"' EXIT
trap 'exit 143' TERM
export GIT_TERMINAL_PROMPT=0
git -C "$source_dir" init -q
git -C "$source_dir" -c credential.helper= fetch -q --no-tags --no-recurse-submodules \
  "https://github.com/$repo.git" refs/heads/main
git -C "$source_dir" merge-base --is-ancestor "$revision" FETCH_HEAD
test "$(git -C "$source_dir" rev-parse "$revision^{commit}")" = "$revision"
mkdir "$dest"
git -C "$source_dir" archive "$revision" Dockerfile pyproject.toml uv.lock src ledger-tools.sha256 LICENSE |
  tar -xf - -C "$dest"
test -z "$(find "$dest" -type l -print -quit)"
python3 release/product.py check "$dest"
git -C "$source_dir" archive --format=tar.gz --prefix=bean-agent-core/ \
  --output="$dest/../bean-agent-core.tar.gz" "$revision"
