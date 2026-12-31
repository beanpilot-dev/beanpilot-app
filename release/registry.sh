#!/usr/bin/env bash
# The three images share one product package. Only version tags are user-facing.
set -euo pipefail
: "${GITHUB_RUN_ID:?}" "${VERSION:?}" "${GITHUB_SHA:?}" "${RUNNER_TEMP:?}"
[[ $GITHUB_RUN_ID =~ ^[1-9][0-9]*$ && $GITHUB_SHA =~ ^[0-9a-f]{40}$ ]]
[[ $VERSION =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
package=ghcr.io/beanpilot-dev/beanpilot
stage=$package:run-$GITHUB_RUN_ID
core=$(<release/core-revision)
[[ $core =~ ^[0-9a-f]{40}$ ]]

digest() {
  docker buildx imagetools inspect --format '{{json .Manifest}}' "$1" |
    jq -er '.digest | select(test("^sha256:[0-9a-f]{64}$"))'
}

check_image() {
  local revision=$GITHUB_SHA
  if [[ $2 == core ]]; then revision=$core; fi
  docker buildx imagetools inspect --format '{{json .Image}}' "$1" |
    jq -e --arg arch "$3" --arg revision "$revision" --arg component "$2" --arg version "$VERSION" '
      (.["linux/" + $arch] // (if $arch == "arm64" then .["linux/arm64/v8"] else null end) // .) |
      .os == "linux" and .architecture == $arch and
      (.config.Labels | .["org.opencontainers.image.source"] == "https://github.com/beanpilot-dev/beanpilot-app" and
      .["org.opencontainers.image.revision"] == $revision and
      .["org.opencontainers.image.version"] == $version and .["io.beanpilot.component"] == $component)' >/dev/null
}

case $1 in
  stage)
    [[ $2 == amd64 || $2 == arm64 ]]
    for name in ui srv core; do
      tag=$stage-$name-$2
      docker tag "beanpilot-test:$name" "$tag"
      docker push "$tag" | tee "$RUNNER_TEMP/push.log"
      pushed=$(sed -nE 's/^.*digest: (sha256:[0-9a-f]{64}) size: .*$/\1/p' "$RUNNER_TEMP/push.log")
      [[ $pushed =~ ^sha256:[0-9a-f]{64}$ ]]
      check_image "$package@$pushed" "$name" "$2"
      echo "${name}_$2=$pushed" >> "$GITHUB_OUTPUT"
    done
    ;;
  join)
    for name in ui srv core; do
      refs=()
      for arch in amd64 arm64; do
        pushed=$(jq -er --arg key "${name}_$arch" '.[$key] | select(test("^sha256:[0-9a-f]{64}$"))' <<<"$BUILDS")
        ref=$package@$pushed
        check_image "$ref" "$name" "$arch"
        refs+=("$ref")
      done
      docker buildx imagetools create --tag "$stage-$name" "${refs[@]}"
      joined=$(digest "$stage-$name")
      docker buildx imagetools inspect --raw "$package@$joined" |
        jq -e --arg amd "${refs[0]#*@}" --arg arm "${refs[1]#*@}" '
          (.manifests | length) == 2 and
          any(.manifests[]; .platform.architecture == "amd64" and .digest == $amd) and
          any(.manifests[]; .platform.architecture == "arm64" and .digest == $arm)' >/dev/null
      echo "$name=$joined" >> "$GITHUB_OUTPUT"
    done
    ;;
  bundle|tag)
    digests=("${UI_DIGEST:?}" "${SRV_DIGEST:?}" "${CORE_DIGEST:?}")
    mkdir -p "$RUNNER_TEMP/product"
    python3 release/product.py bundle "$VERSION" "$RUNNER_TEMP/product" "$GITHUB_SHA" \
      "$GITHUB_RUN_ID" "${digests[@]}"
    for name in ui srv core; do
      expected=${digests[0]}
      digests=("${digests[@]:1}")
      ref=$package@$expected
      for arch in amd64 arm64; do check_image "$ref" "$name" "$arch"; done
      if [[ $1 == tag ]]; then
        tag=$package:$VERSION-$name
        if prior=$(digest "$tag" 2>"$RUNNER_TEMP/lookup-error"); then
          test "$prior" = "$expected" || { echo 'A different version tag exists.' >&2; exit 1; }
        else
          grep -Eiq 'manifest unknown|manifest_unknown|: not found$' "$RUNNER_TEMP/lookup-error" || exit 1
          docker buildx imagetools create --prefer-index=false --tag "$tag" "$ref"
        fi
        test "$(digest "$tag")" = "$expected"
      fi
    done
    ;;
  *) exit 2 ;;
esac
