# Source once per test run, before creating any container. A random ownership
# label survives even when Docker creates a container but never returns its ID.
fixture_label="dev.beanpilot.test-run=$(node -p 'crypto.randomBytes(16).toString("hex")')"
[[ $fixture_label =~ ^dev\.beanpilot\.test-run=[a-f0-9]{32}$ ]] || exit 1
fixture_dir=''

remove_fixtures() {
  local status=$? ids id failed=0
  trap - EXIT
  trap '' HUP INT TERM
  if ids=$(docker ps --all --quiet --no-trunc --filter "label=$fixture_label"); then
    while IFS= read -r id; do
      [[ -n $id ]] || continue
      if [[ ! $id =~ ^[a-f0-9]{64}$ ]] || ! docker rm -fv "$id" >/dev/null; then
        failed=1
      fi
    done <<< "$ids"
  else
    failed=1
  fi
  if [[ -n $fixture_dir ]]; then
    rm -rf -- "$fixture_dir" || failed=1
  fi
  if (( failed )); then
    echo "Test fixture cleanup failed." >&2
    if (( status == 0 )); then status=1; fi
  fi
  exit "$status"
}
trap remove_fixtures EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Run in the caller's shell so a failed start immediately triggers cleanup.
start_fixture() {
  fixture_id=$(docker create --label "$fixture_label" "$@")
  [[ $fixture_id =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid fixture container ID." >&2; return 1; }
  docker start "$fixture_id" >/dev/null
}
