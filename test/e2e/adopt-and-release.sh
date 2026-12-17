#!/bin/bash
# E2E: a project adopts ReleaseKit with `releasekit init`, then makes two real releases to a local remote

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/helpers.sh"

REMOTE_DIR=""
cleanup() {
  cleanup_repo
  if [[ -n "$REMOTE_DIR" && -d "$REMOTE_DIR" ]]; then
    rm -rf "$REMOTE_DIR"
  fi
}
trap cleanup EXIT

echo "=== E2E: Adopt and Release Tests ==="

# Calls the `releasekit` bin directly: run_cli writes a missing record first, which would leave init nothing to do.
releasekit_init() {
  node "$(package_dist release)/dispatcher.js" init "$@"
}

remote_record() {
  git -C "$REMOTE_DIR" show main:releasekit.versions.json | jq -c --arg path "$1" '.[$path]'
}

assert_equals() {
  local what="$1"
  local expected="$2"
  local actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    echo "FAIL: Expected $what to be $expected, got $actual"
    exit 1
  fi
  echo "PASS: $what is $actual"
}

assert_remote_tag() {
  if [[ -z "$(git -C "$REMOTE_DIR" tag --list "$1")" ]]; then
    echo "FAIL: Expected tag $1 on the remote"
    exit 1
  fi
  echo "PASS: Tag $1 is on the remote"
}

change_pkg_a() {
  echo "$1" >> packages/pkg-a/changes.txt
  git add -A
  git commit -q -m "$1"
  git rev-parse HEAD
}

release() {
  local output exit_code
  set +e
  output=$(run_cli_json releasekit release --json --project-dir "$REPO_DIR")
  exit_code=$?
  set -e
  assert_exit_code 0 "$exit_code" >&2
  echo "$output"
}

echo ""
echo "--- Test: init, then a feat release, then a fix release ---"
REMOTE_DIR=$(mktemp -d)
git init -q --bare -b main "$REMOTE_DIR"
create_git_repo
git remote add origin "$REMOTE_DIR"
mkdir -p packages/pkg-a packages/pkg-b
cat > package.json <<EOF
{ "name": "adopt-monorepo", "version": "0.0.0", "private": true }
EOF
cat > pnpm-workspace.yaml <<EOF
packages:
  - 'packages/*'
EOF
for pkg in pkg-a pkg-b; do
  cat > "packages/$pkg/package.json" <<EOF
{ "name": "$pkg", "version": "1.0.0" }
EOF
done
create_releasekit_config '{
  "version": { "sync": false, "packageSpecificTags": true },
  "notes": { "changelog": { "mode": "packages" } },
  "publish": { "npm": { "enabled": false }, "githubRelease": { "enabled": false } }
}'
git_commit "chore: initial commit"
git tag pkg-a@v1.0.0
git tag pkg-b@v1.0.0
git push -q origin main --tags
change_pkg_a "fix: handle an empty widget list" > /dev/null

releasekit_init --tag-template '${packageName}@v${version}'
initial_b=$(jq -c '.["packages/pkg-b"]' releasekit.versions.json)
for pkg in pkg-a pkg-b; do
  assert_equals "$pkg's adopted entry" "{\"version\":\"1.0.0\",\"at\":\"$(git rev-list -n 1 "$pkg@v1.0.0")\"}" \
    "$(jq -c --arg path "packages/$pkg" '.[$path] | {version, at}' releasekit.versions.json)"
done
git add releasekit.versions.json
git commit -q -m "chore: adopt releasekit"
git push -q origin main

feat_sha=$(change_pkg_a "feat: add a widget")
first=$(release)
assert_version "1.1.0" "$(get_updated_version pkg-a "$first")"
assert_not_updated pkg-b "$first"
assert_equals "pkg-a's record entry" "{\"version\":\"1.1.0\",\"at\":\"$feat_sha\"}" "$(remote_record packages/pkg-a | jq -c '{version, at}')"
assert_equals "pkg-b's record entry" "$initial_b" "$(remote_record packages/pkg-b)"
assert_remote_tag pkg-a@v1.1.0
first_changelog=$(git -C "$REMOTE_DIR" show main:packages/pkg-a/CHANGELOG.md)
assert_contains "$first_changelog" "add a widget"
assert_contains "$first_changelog" "handle an empty widget list"

fix_sha=$(change_pkg_a "fix: stop the widget flickering")
second=$(release)
assert_version "1.1.1" "$(get_updated_version pkg-a "$second")"
assert_equals "pkg-a's second changelog" '["stop the widget flickering"]' \
  "$(echo "$second" | jq -c '[.versionOutput.changelogs[] | select(.packageName == "pkg-a") | .entries[].description]')"
assert_equals "pkg-a's record entry" "{\"version\":\"1.1.1\",\"at\":\"$fix_sha\"}" "$(remote_record packages/pkg-a | jq -c '{version, at}')"
assert_equals "pkg-b's record entry" "$initial_b" "$(remote_record packages/pkg-b)"
assert_remote_tag pkg-a@v1.1.1
changelog=$(git -C "$REMOTE_DIR" show main:packages/pkg-a/CHANGELOG.md)
assert_contains "$changelog" "## [1.1.1]"
assert_contains "$changelog" "stop the widget flickering"
assert_contains "$changelog" "## [1.1.0]"

echo ""
echo "=== All adopt and release tests passed ==="
