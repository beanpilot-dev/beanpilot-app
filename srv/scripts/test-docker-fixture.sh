#!/usr/bin/env bash
# Offline fault injection. Re-enter a fresh shell so errexit and EXIT traps
# behave exactly as in the two harnesses, even when asserting a nonzero exit.
set -euo pipefail
cd "$(dirname "$0")"

if (( $# > 0 )); then
  scenario=$1
  first=$(printf '%064d' 1)
  second=$(printf '%064d' 2)
  docker() {
    case "$1" in
      create)
        [[ $2 == --label && $3 == "$fixture_label" ]] || return 99
        [[ $scenario != collision && $scenario != partial ]] || return 125
        echo "$first"
        ;;
      start)
        [[ $2 == "$first" ]] || return 99
        [[ $scenario != start ]] || return 125
        ;;
      ps)
        [[ "$*" == "ps --all --quiet --no-trunc --filter label=$fixture_label" ]] || return 99
        [[ $scenario != collision ]] || return 0
        echo "$first"
        if [[ $scenario == cleanup || $scenario == both ]]; then echo "$second"; fi
        ;;
      rm)
        [[ $2 == -fv ]] || return 99
        if [[ $3 == "$first" ]]; then
          echo removed-first
          [[ $scenario != cleanup && $scenario != both ]] || return 1
        elif [[ $3 == "$second" ]]; then
          echo removed-second
        else
          echo unexpected-target
          return 99
        fi >> "$removal_log"
        ;;
      *) return 99 ;;
    esac
  }
  source ./docker-fixture.sh
  start_fixture postgres:16
  case "$scenario" in
    cancelled) kill -TERM "$$" ;;
    both) exit 42 ;;
  esac
  exit 0
fi

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
check() {
  local scenario=$1 expected=$2 removed=$3 status=0
  : > "$scratch/removed"
  removal_log="$scratch/removed" bash ./test-docker-fixture.sh "$scenario" 2>"$scratch/stderr" || status=$?
  if [[ $status != "$expected" || $(<"$scratch/removed") != "$removed" ]]; then
    echo "Unexpected container cleanup for $scenario (exit $status)." >&2
    exit 1
  fi
  if [[ $scenario == cleanup || $scenario == both ]]; then
    grep -q 'Test fixture cleanup failed.' "$scratch/stderr"
  fi
}
check success 0 removed-first
check collision 125 ''
check partial 125 removed-first
check start 125 removed-first
check cancelled 143 removed-first
check cleanup 1 $'removed-first\nremoved-second'
check both 42 $'removed-first\nremoved-second'
