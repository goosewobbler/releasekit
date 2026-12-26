# CI Setup

This guide covers common GitHub Actions patterns for automating releases with `@releasekit/release`.

## Prerequisites

All workflows require:

- `fetch-depth: 0` on checkout — ReleaseKit reads git history to determine version bumps
- A `GITHUB_TOKEN` with `contents: write` permission for tagging and GitHub Releases, and `pull-requests: read` so `releasekit release` can read the labels of the merged PR it's releasing (see [Merged-PR labels](../../../docs/cli.md#merged-pr-labels))
- Node.js 22.12+

---

## Minimal Setup (push to main)

Trigger a release on every push to `main`. If there are no releasable commits, the command exits cleanly with code 0 and does nothing. The example sets `ci.releaseTrigger: "commit"`, so a merged PR releases unless it's labelled `release:skip`.

The workflow is [`examples/ci/minimal`](../../../examples/ci/minimal/release.yml). Its release step:

```yaml
- run: pnpm exec releasekit release
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    # Token-based npm publishing instead of OIDC? Drop `id-token: write` and add:
    # NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

---

## Label-Based Trigger

Only release when a PR is merged with a release label. Conventional commits determine the changelog entries; the label controls whether and at what level to bump.

The release labels are `bump:patch`, `bump:minor` and `bump:major`, plus `release:graduate` to graduate a prerelease. Add `channel:prerelease` alongside a bump label to release a prerelease. The names are configurable: see [`ci.labels`](../../../docs/configuration.md#cilabels).

#### Create the labels

The labels above aren't created automatically. Create them — plus any `scope:*` and standing-PR labels your config adds — with:

```bash
releasekit labels sync
```

In CI, add `--check`: it exits non-zero on a missing label, catching the silent failure where a mistyped `bump:minor` just skips the release. See the [CLI reference](../../../docs/cli.md#releasekit-labels).

#### Label combinations

| Labels | Current version | Result |
|--------|-----------------|--------|
| `bump:patch` | `1.0.0` | `1.0.1` |
| `bump:minor` | `1.0.0` | `1.1.0` |
| `bump:major` | `1.0.0` | `2.0.0` |
| _(no `bump:*` label — commit-driven)_ | `1.0.0-next.6` | `1.0.0-next.7` — advances the prerelease counter, whatever the commits' magnitude |
| `bump:patch` | `1.0.0-next.6` | `1.0.0-next.7` — advances the prerelease counter |
| `bump:minor` | `1.0.0-next.6` | `1.1.0-next.0` — starts a fresh minor prerelease line |
| `bump:major` | `1.0.0-next.6` | `2.0.0-next.0` — starts a fresh major prerelease line |
| `channel:prerelease` + `bump:patch` | `1.0.0` | `1.0.1-next.0` |
| `channel:prerelease` + `bump:minor` | `1.0.0` | `1.1.0-next.0` |
| `channel:prerelease` + `bump:major` | `1.0.0` | `2.0.0-next.0` |
| `channel:prerelease` + `bump:patch` | `1.0.0-next.6` | `1.0.1-next.0` — starts a fresh patch prerelease line |
| `channel:prerelease` + `bump:minor` | `1.0.0-next.6` | `1.1.0-next.0` — starts a fresh minor prerelease line |
| `channel:prerelease` + `bump:major` | `1.0.0-next.6` | `2.0.0-next.0` — starts a fresh major prerelease line |
| `channel:prerelease` alone | any | No release — add a `bump:*` label |
| `release:graduate` alone | `1.0.0-next.6` | `1.0.0` |
| `release:graduate` alone | `1.0.0` | No release — already at stable version |
| `release:graduate` + any `bump:*` | `1.0.0-next.6` | `1.0.0` — bump label is ignored during stable promotion |
| `release:graduate` + `bump:minor` | `1.0.0` | `1.1.0` — bump applies to already-stable packages |

In short:

- **A prerelease stays on its line** until `release:graduate` promotes it. Each package follows its own line, so one merge can ship `10.2.0` of a stable package and `1.1.0-next.0` of another.
- **To advance a prerelease's counter**, let the commits set the bump, or use `bump:patch`. `bump:minor`, `bump:major`, and any bump with `channel:prerelease` start a fresh line instead.
- **`channel:prerelease` needs a `bump:*` label** to release anything. `release:graduate` doesn't, because it leads to exactly one version.

On a standing PR the merge is the trigger, so both labels only change what the next merge releases: see [Label semantics](./standing-pr.md#label-semantics-in-standing-pr-mode).

The workflow is [`examples/ci/label-driven`](../../../examples/ci/label-driven/release.yml).

Configure the trigger in `releasekit.config.json`:

```json
{
  "ci": {
    "releaseTrigger": "label",
    "labels": {
      "major": "bump:major",
      "minor": "bump:minor",
      "patch": "bump:patch"
    }
  }
}
```

Without a `bump:*` or `release:graduate` label on the merged PR, `releasekit release` exits 0 without releasing. The `labels` block shown above reflects the defaults — omit it if your repository already uses those label names.

See the [configuration reference](../../../docs/configuration.md#ci) for all `ci.*` options.

### Scope labels

For monorepos, scope labels let a single PR target a subset of packages without naming each one. Map a label to a glob of package names in `ci.scopeLabels`:

```json
{
  "ci": {
    "releaseTrigger": "label",
    "scopeLabels": {
      "scope:core": "@myorg/core-*",
      "scope:cli": "@myorg/cli"
    }
  }
}
```

When a PR is merged with a `scope:*` label and a `bump:*` label, `releasekit release` resolves the glob and releases only the matching packages. A scope label alone doesn't trigger a release with `releaseTrigger: "label"`. Without a scope label, it releases all packages with releasable changes since their last release.

The CLI accepts `--scope <name>` to apply the same resolution from the command line:

```bash
pnpm exec releasekit release --scope core
# or: npx releasekit release --scope core
```

Either `--scope` or `--target` replaces a merged PR's scope label, and `--scope` wins if you pass both. Use `--target @myorg/foo,@myorg/bar` when you want explicit package names without going through the label map.

---

## PR Preview Comments

Post a comment on each PR showing what would be released if merged. Requires `pull-requests: write`.

The workflow is [`examples/ci/release-preview`](../../../examples/ci/release-preview/release-preview.yml).

### Flagging stale previews after a release

A preview is computed on `pull_request` events. When a release moves `main`, GitHub does **not**
re-fire those events on other open PRs, so each one's prediction stays frozen at the *pre-release*
baseline until it's pushed again. Turn on stale marking to flag this:

```jsonc
{
  "ci": {
    "prPreview": { "enabled": true, "markStaleAfterRelease": true }
  }
}
```

With `markStaleAfterRelease` on, each standing-PR publish, and each `releasekit release` that pushes the
release branch, marks the previews on open PRs into that branch as stale; `releasekit publish` on its own
doesn't. Each preview updates on its PR's next push or label change. Only the 50 most recently updated
PRs are checked, and the release job needs `pull-requests: write`, which the direct-release examples leave
out. It's best-effort: failures only warn, and a preview job already running when the release lands can
replace the mark with a pre-release preview.
(`ci.prPreview: true` remains valid shorthand for `{ "enabled": true }`.)

---

## Standing Release PR

Release changes accumulate in one PR that updates itself as commits land on `main`, and merging it publishes them. To set it up:

1. Turn on **Allow GitHub Actions to create and approve pull requests** (Settings → Actions → General → Workflow permissions).
2. Create a `release` environment restricted to `main`, and store the registry tokens in it.
3. Set `ci.releaseStrategy: "standing-pr"` in `releasekit.config.json`.
4. Copy [`standing-pr.yml`](../../../examples/ci/standing-pr/standing-pr.yml) into `.github/workflows/`.
5. Exempt the release branch from your build and test CI.
6. Protect `release/next` and `main` with rulesets, since merging the PR is the publish.

The [standing release PR guide](./standing-pr.md) covers each step, then the labels, package selection, release notes and edge cases.

### The release environment

Moved to [The release environment](./standing-pr.md#the-release-environment).

### Workflow token approvals

Moved to [Workflow token approvals](./standing-pr.md#workflow-token-approvals).

### Keeping CI off the standing PR

Moved to [Keeping CI off the standing PR](./standing-pr.md#keeping-ci-off-the-standing-pr).

---

## npm OIDC Trusted Publishing (Recommended)

With OIDC, no `NPM_TOKEN` secret is required. The workflow exchanges a GitHub-issued OIDC token for a short-lived npm token at publish time.

**Requirements:**
- npm 11.5.1 or later, which Node 24 ships. Node 22's npm 10 is too old.
- Each package must have a **trusted publisher** configured at npmjs.com (package Settings → Trusted publishing → add a GitHub Actions publisher for your repo and workflow, and, for the standing-PR example, the `release` environment)

The workflow needs:

```yaml
permissions:
  contents: write
  id-token: write    # grants the OIDC token
  pull-requests: read
```

ReleaseKit detects OIDC availability automatically (`npm-auth: auto`). To force it:

```json
{
  "publish": {
    "npm": { "auth": "oidc" }
  }
}
```

---

## Rust and Dart Publishing

Crates and Dart packages publish in the same run as npm packages. Each registry needs its own credentials: see [Auth for crates.io](../../../docs/rust.md#auth) and [Auth for pub.dev](../../../docs/dart.md#auth).

---

## Prerelease Workflow

The workflow is [`examples/ci/prerelease`](../../../examples/ci/prerelease/prerelease.yml): a manual `workflow_dispatch` with an `identifier` input. Pass the input through `env`, not inline, so the shell never runs it:

```yaml
- run: pnpm exec releasekit release --prerelease "$PRERELEASE_IDENTIFIER"
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    PRERELEASE_IDENTIFIER: ${{ inputs.identifier }}
```

---

## Monorepo Targeted Release

Release only specific packages, by name or glob:

```bash
pnpm exec releasekit release --target @myorg/core,@myorg/cli
# or: npx releasekit release --target @myorg/core,@myorg/cli
```

---

## Dry Run in CI

Useful for verifying pipeline setup before enabling real releases:

```yaml
- run: pnpm exec releasekit release --dry-run --json
```

`--dry-run` prints what would happen without modifying any files, creating tags, or publishing packages. `--json` emits structured output for inspection.
