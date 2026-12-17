#!/bin/bash
# E2E tests for `releasekit init` adopting a project's releases

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/helpers.sh"

trap cleanup_repo EXIT

echo "=== E2E: Init Tests ==="

cd "$SCRIPT_DIR"

# Not run_cli: it writes the version record first, which is init's job here, and maps `releasekit` to releasekit-release.
run_releasekit() {
  node "$(package_dist release)/dispatcher.js" "$@"
}

new_repo() {
  cd "$SCRIPT_DIR"
  cleanup_repo
  create_git_repo
}

create_monorepo() {
  mkdir -p packages/pkg-a packages/pkg-b
  cat > package.json <<EOF
{ "name": "test-monorepo", "version": "0.0.0", "private": true }
EOF
  cat > pnpm-workspace.yaml <<EOF
packages:
  - 'packages/*'
EOF
  cat > packages/pkg-a/package.json <<EOF
{ "name": "@test/pkg-a", "version": "1.2.3" }
EOF
  cat > packages/pkg-b/package.json <<EOF
{ "name": "@test/pkg-b", "version": "2.0.0" }
EOF
}

# Test: a changesets-style monorepo continues its tags
echo ""
echo "--- Test: init continues an adopted monorepo's tags ---"
new_repo
create_monorepo
git_commit "chore: release"
git tag "@test/pkg-a@1.2.3"
git tag "@test/pkg-b@2.0.0"

init_output=$(run_releasekit init 2>&1) || { echo "FAIL: init exited non-zero:"; echo "$init_output"; exit 1; }

version_config=$(jq -c '.version' releasekit.config.json)
assert_contains "$version_config" '"tagTemplate":"${fullPackageName}@${version}"'
assert_contains "$version_config" '"packageSpecificTags":true'
assert_contains "$version_config" '"sync":false'
assert_contains "$init_output" 'from tags such as @test/pkg-a@1.2.3'
assert_version "1.2.3" "$(jq -r '."packages/pkg-a".version' releasekit.versions.json)"
assert_version "2.0.0" "$(jq -r '."packages/pkg-b".version' releasekit.versions.json)"

git add releasekit.versions.json
git commit -q -m "chore: adopt the version record"
git add -A
git commit -q -m "chore: add the releasekit config"
echo "// fixed" > packages/pkg-a/index.js
git add -A
git commit -q -m "fix: correct a typo"

set +e
output=$(run_cli_json releasekit release --dry-run --json --project-dir "$REPO_DIR")
exit_code=$?
set -e

assert_exit_code 0 "$exit_code"
assert_version "1.2.4" "$(get_updated_version "@test/pkg-a" "$output")"
assert_update_has_tag "@test/pkg-a" "@test/pkg-a@1.2.4" "$output"
previous=$(echo "$output" | jq -r '.versionOutput.updates[] | select(.packageName == "@test/pkg-a") | .previousVersion')
assert_contains "$previous" "@test/pkg-a@1.2.3"
assert_not_updated "@test/pkg-b" "$output"

# Test: an existing config is kept, and its differences reported
echo ""
echo "--- Test: init keeps an existing config ---"
new_repo
create_monorepo
create_releasekit_config '{"version":{"packageSpecificTags":true}}'
git_commit "chore: release"
git tag "@test/pkg-a@1.2.3"
git tag "@test/pkg-b@2.0.0"
before=$(cat releasekit.config.json)

init_output=$(run_releasekit init 2>&1) || { echo "FAIL: init exited non-zero:"; echo "$init_output"; exit 1; }

if [[ "$(cat releasekit.config.json)" != "$before" ]]; then
  echo "FAIL: init changed the existing config"
  exit 1
fi
echo "PASS: The existing config is unchanged"
assert_contains "$init_output" "releasekit.config.json differs from the repo's releases"
assert_contains "$init_output" 'tagTemplate: "${fullPackageName}@${version}"'

# Test: a repo with no release tags gets ReleaseKit's defaults
echo ""
echo "--- Test: init starts a new series without release tags ---"
new_repo
create_package_json "solo" "1.0.0"
git_commit "chore: init"

init_output=$(run_releasekit init 2>&1) || { echo "FAIL: init exited non-zero:"; echo "$init_output"; exit 1; }

if [[ "$(jq '.version' releasekit.config.json)" != "null" ]]; then
  echo "FAIL: Expected no version settings, got $(jq -c '.version' releasekit.config.json)"
  exit 1
fi
echo "PASS: The config has no version settings"
assert_contains "$init_output" "ReleaseKit's tags start a new series"

echo ""
echo "=== All init tests passed ==="
