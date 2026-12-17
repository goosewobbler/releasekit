# CLI Reference

ReleaseKit ships a unified `releasekit` command plus three standalone binaries. This page is a reference: one section per command with a flags table and a short example. For workflows and concepts, start with [Getting Started](./getting-started.md) and the [Architecture](./architecture.md) guide.

## Binaries

| Binary | Provided by | Commands |
|---|---|---|
| `releasekit` | `@releasekit/release` | `preview` (default), `release`, `gate`, `standing-pr`, `refresh-after-release`, `backfill`, `init`, `labels`, `version`, `notes`, `publish` |
| `releasekit-release` | `@releasekit/release` | `preview` (default), `release`, [`gate`](#releasekit-release-gate), `standing-pr`, `refresh-after-release`, [`backfill`](#releasekit-release-backfill) |
| `releasekit-version` | `@releasekit/version` | `version` |
| `releasekit-notes` | `@releasekit/notes` | `notes` |
| `releasekit-publish` | `@releasekit/publish` | `publish` |

The `releasekit` dispatcher re-exports `version`, `notes`, and `publish`, so `releasekit version` and `releasekit-version` are equivalent. Examples below use `releasekit`.

> **Conventions:** `<value>` is required; `[value]` is optional. Boolean flags default to `false` unless noted. Every command accepts `--help`. `--version` prints the binary version. `--project-dir <path>` runs the command in that folder; a relative `--config` or `--output` is resolved from the directory you run in.

---

## JSON output contract

Every command that produces a JSON result — `release`, `gate`, `standing-pr`, `version`, and `publish` — emits it as a single **envelope**, one uniform shape shared by humans, CI, and agents. `--output <path>` writes the same envelope to a file instead of stdout (the reliable channel for the GitHub Action, since stdout can be polluted by subprocess or log noise, and a single stray byte breaks JSON parsing).

```jsonc
{
  "schemaVersion": 1,   // envelope contract version; stable across minor releases
  "status": "success",  // "success" | "error"
  "changed": true,      // did the command change state, or was everything already as desired?
  "data": { /* … */ },  // command-specific payload (VersionOutput, gate result, …); null on error, unless publish failed partway
  "warnings": [{ "code": "…", "message": "…" }],
  "errors": [{ "code": "…", "category": "…", "retryable": false, "message": "…" }]
}
```

- **`data`** carries the command's payload verbatim — the envelope wraps it, never replaces it. `releasekit release --json` exposes its `VersionOutput` at `data.versionOutput`, and `releasekit version --json` at `data`. It is `null` on error, unless a publish failed partway (see below).
- **`changed`** separates real work from a no-op:
  - A dry run is never `changed`.
  - `publish`: a registry publish or a new release commit.
  - `standing-pr publish`: registry publishes only, since the merge already made the commit. A re-run where every version was already published reports `false`.
  - `standing-pr merge`: the merge. No open standing PR reports `false`.
  - `gate` and `standing-pr resolve` are read-only, so always `false`.
- **`errors[]`** replaces prose-only failures in JSON mode. Each carries a stable machine `code`, a coarse `category` (its family in the table below), a `retryable` flag (only `true` for known-transient failures — a timeout, 429, or 5xx from a provider — so an agent never retries an unknown failure), and a human `message`.
- **Stream discipline:** the envelope is the only thing on stdout; all diagnostics (progress, warnings, error text) go to stderr. Parsing stdout as JSON is always safe, and no command prompts interactively on a CI path.

### Chaining `version`, `notes`, and `publish`

`notes` and `publish` read the `VersionOutput` from the envelope's `data`. `notes` doesn't print it back out, so it can't sit mid-pipe: give each stage the same file. `publish` commits the files `version` changed plus whatever is staged, so stage the changelogs `notes` wrote first:

```sh
releasekit version --output version.json
releasekit notes --input version.json
git add CHANGELOG.md   # or each package's changelog in `packages` mode
releasekit publish --input version.json
```

`publish` runs [`git.formatCommand`](./configuration.md#git) only on the files its input lists, so format the changelogs before you stage them.

`publish` also reads stdin, so `releasekit version --json | releasekit publish` works when no notes step is needed.

A bare `VersionOutput` is still accepted. Feeding a failed stage's envelope forward fails as an input error (exit 3) whose message names that stage's code, rather than a schema error about missing fields.

When `publish` fails partway, its error envelope carries what already landed in `data`, reports `changed: true` if anything did, and names the failing stage in the error `message`. `release` and `standing-pr publish` report a failure in their publish stage the same way, so `data` then holds the publish output rather than their usual payload. Re-running `publish` on the same tree resumes it: it reuses the release commit and tags already at HEAD, skips versions already on the registry, and retries the rest.

### Error codes and exit codes

| `code` | `category` | Exit code |
|---|---|---|
| `GENERAL_ERROR` | `general` | 1 |
| `CONFIG_ERROR` | `config` | 2 |
| `INPUT_ERROR` | `input` | 3 |
| `TEMPLATE_ERROR` | `template` | 4 |
| `LLM_ERROR` | `llm` | 5 |
| `GITHUB_ERROR` | `github` | 6 |
| `GIT_ERROR` | `git` | 7 |
| `VERSION_ERROR` | `version` | 8 |
| `PUBLISH_ERROR` | `publish` | 9 |

Commands report more specific codes than these nine (`INPUT_VALIDATION_ERROR`, `PIPELINE_STAGE_ERROR`, …). `errors[].code` is the specific code; `category` and the exit code are its family's, so scripts can branch on the family. For example, `publish` exits 3 for any input problem, 2 for an invalid config, and 9 for any pipeline failure (`PIPELINE_STAGE_ERROR`, with the failing stage in the message). `release` and `standing-pr` report a failing stage's own code.

`schemaVersion` bumps only on a breaking change to the envelope shape and is stable across minor releases, so agents and CI can pin against it. A consumer reading an envelope from a **newer** producer fails with a version-mismatch error rather than acting on a payload whose shape it may not understand.

---

## `releasekit preview`

Post a release preview comment on the current pull request. This is the default command, so `releasekit` with no arguments runs `preview`.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |
| `--pr <number>` | string | auto | PR number (auto-detected from GitHub Actions) |
| `--repo <owner/repo>` | string | auto | Repository (auto-detected from `GITHUB_REPOSITORY`) |
| `-p, --prerelease [identifier]` | boolean \| string | auto | Force prerelease preview (auto-detected by default) |
| `--stable` | boolean | `false` | Force stable release preview (graduation from prerelease) |
| `-t, --target <packages>` | string | all | Target specific packages (comma-separated) |
| `-d, --dry-run` | boolean | `false` | Print the comment to stdout without posting (GitHub context not available in dry-run mode) |

```bash
releasekit preview --dry-run
```

---

## `releasekit release`

Run the full release pipeline: version, changelog, publish, git, and GitHub Release.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `-d, --dry-run` | boolean | `false` | Preview all steps without side effects |
| `-b, --bump <type>` | `patch` \| `minor` \| `major` \| `prerelease` | auto | Force bump type |
| `-p, --prerelease [identifier]` | boolean \| string | - | Create prerelease version |
| `--stable` | boolean | `false` | Graduate prerelease packages to stable without bumping |
| `--allow-first-bump` | boolean | `false` | Apply a bump on a first release with an already-stable manifest, which otherwise fails the run (see [`version.allowFirstBump`](./configuration.md#version)) |
| `-s, --sync` | boolean | `false` | Use synchronized versioning across all packages |
| `-t, --target <packages>` | string | merged PR's `scope:*` label, else all | Target specific packages (comma-separated) |
| `--include-prerequisites` | boolean | `false` | Also release the changed internal dependencies of `--target` packages (and the rest of their groups) |
| `--scope <name>` | string | - | Resolve scope name to target packages from `ci.scopeLabels` config |
| `--branch <name>` | string | current | Override the git branch used for push |
| `--npm-auth <method>` | `auto` \| `oidc` \| `token` | `auto` | NPM auth method |
| `--draft` | boolean | `false` | Manual mode: compute the release and open a tracking issue with editable notes for review, instead of publishing |
| `--from-draft <number>` | number | - | Manual mode: publish from a reviewed draft tracking issue (applies its edited notes), then close it |
| `--skip-notes` | boolean | `false` | Skip changelog generation |
| `--skip-publish` | boolean | `false` | Skip registry publishing and git operations |
| `--skip-git` | boolean | `false` | Skip git commit/tag/push, and with it the GitHub Release |
| `--skip-github-release` | boolean | `false` | Skip GitHub release creation |
| `--skip-verification` | boolean | `false` | Skip post-publish verification |
| `-j, --json` | boolean | `false` | Output results as JSON |
| `--output <path>` | string | stdout | Write the JSON result to a file instead of stdout |
| `-v, --verbose` | boolean | `false` | Verbose logging |
| `-q, --quiet` | boolean | `false` | Suppress non-error output |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |

`--stable` and `--prerelease` are mutually exclusive, as are `--draft` and `--from-draft`.

```bash
releasekit release --dry-run
```

### Merged-PR labels

In GitHub Actions (`GITHUB_REPOSITORY`, `GITHUB_SHA` and `GITHUB_TOKEN` set, outside `workflow_dispatch`), `release` first makes [`gate`](#releasekit-release-gate)'s decision on the merged PR the pushed commit came from. A PR calls for a release with a `bump:*` or `release:graduate` label under `ci.releaseTrigger: "label"`, without `release:skip` under `"commit"`, and with `release:immediate` in `standing-pr` strategy.

- **No release**: the PR's labels don't call for one, HEAD matches `release.ci.skipPatterns`, or, with sync versioning, a newer tag already contains the pushed commit (a re-run after the checkout moved past its release). `release` exits 0, logs the reason, and `--json` reports `changed: false`. A PR with conflicting labels blocks the release the same way.
- **Release**: the winning PR's `bump:*` and `channel:prerelease` labels set the bump (under `"commit"`, commits set it: only `bump:major` overrides it, and `channel:prerelease` makes it a prerelease), `release:graduate` the graduation and `scope:*` the target. `--bump`, `--stable` or `--prerelease` replace its bump and channel, and `--target` or `--scope` its scope. Without a scope label, every changed package releases. Without sync versioning, a package with a newer tag that already contains the pushed commit is skipped.
- **A direct push** (the pushed commit isn't from a merged PR): under `"commit"` in direct strategy, `release` releases from commits. Elsewhere it carries no labels, so it doesn't release.
- **No GitHub context**: `release` releases from commits.

Only the pushed commit's PR counts. A push that carries several merges is decided by the last one, and a run cancelled before it releases (say, by a later push) doesn't pass its PR's labels on to the next run; re-run it to release that PR.

In a `workflow_run`, the pushed commit is the one the triggering run tested. If the branch has moved past it, the run skips rather than release untested commits, so while merges land faster than CI finishes, nothing releases until a run tests the tip. The next release includes the skipped commits; to release them sooner, dispatch the release workflow with the bump the PR's labels asked for (`--bump`, `--prerelease` or `--stable`).

Under `ci.standingPr.authorization.enforceMergeAuthor`, `release` refuses a merged PR whose merger lacks the required permission, and posts the [failure report](./troubleshooting.md#the-failure-report) on it. A direct push has no merger, so it isn't checked.

Looking up the PR needs `pull-requests: read`. If the lookup fails, `release` fails and names the permission. `--draft` and `--from-draft` ignore PR labels.

### Draft-then-dispatch (manual mode)

Manual mode has no standing PR, so there is no PR body to review release notes in before they ship. `--draft` / `--from-draft` add a two-phase review surface:

```bash
# Phase 1 — compute the release and open a "Release draft" tracking issue (labelled
# `release:draft`) holding the editable per-package notes. Nothing is published.
releasekit release --draft

# A human edits the notes in the issue body, keeping the <!-- releasekit-notes... --> markers.

# Phase 2 — publish exactly that release with the edited notes, then close the issue.
releasekit release --from-draft 123
```

Re-running `--draft` updates its open draft in place. The draft is pinned to the commit it was computed at: if `main` moves before you dispatch, `--from-draft` refuses and asks you to re-run `--draft`. To cancel a draft, close its issue: `--from-draft` refuses a closed issue, or one without the `release:draft` label. Any other refusal posts the [failure report](./troubleshooting.md#the-failure-report) on the draft issue. `--draft --dry-run` reports the issue it would open or update without writing to GitHub. Both phases need `GITHUB_REPOSITORY` and a `GITHUB_TOKEN` with `issues: write`. Use the workflow's token or a GitHub App installation token: `--from-draft` only accepts a manifest posted by the bot that opened the draft issue, so `--draft` fails with a personal token.

---

## `releasekit standing-pr`

Manage the standing release PR (create/update or publish on merge). Pick a subcommand: `update`, `publish`, or `merge`. All three need `GITHUB_REPOSITORY` and `GITHUB_TOKEN`, and share these options:

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |
| `--npm-auth <method>` | `auto` \| `oidc` \| `token` | `auto` | NPM auth method |
| `-j, --json` | boolean | `false` | Output results as JSON |
| `--output <path>` | string | stdout | Write the JSON result to a file instead of stdout |
| `-v, --verbose` | boolean | `false` | Verbose logging |
| `-q, --quiet` | boolean | `false` | Suppress non-error output |

### `releasekit standing-pr update`

Calculate versions, commit to the release branch, and create/update the standing PR. Without the GitHub variables, it fails before touching the release branch. A run whose checkout is a release commit does nothing, unless `--reconcile` is set, a `labeled`, `unlabeled`, `edited` or `workflow_dispatch` event started it, or it's a scheduled run and that release is tagged.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-t, --target <packages>` | string | labels | Ad-hoc override: release only these packages (comma-separated). Wins over label-derived targets |
| `--include-prerequisites` | boolean | `false` | With `--target`, also release the changed internal dependencies (and group members) of the targets |
| `--reconcile` | boolean | `false` | Bypass the skip-pattern guard so a post-release reconcile run still updates the standing PR (HEAD is a release commit at that point), and analyse the latest `origin/<base>` rather than the checkout |
| `--ack` | boolean | `false` | On a `labeled`, `unlabeled`, `edited` or `workflow_dispatch` run, show an in-progress banner at the top of the standing PR body while the update runs. See [In-progress feedback](../packages/release/docs/ci-setup.md#in-progress-feedback) |

```bash
releasekit standing-pr update --reconcile
```

While the base branch holds a release whose tags aren't on the remote yet, the update returns `noop` with a `reason` instead of bumping on top of it. [CI setup](../packages/release/docs/ci-setup.md#lifecycle-and-edge-cases) says when it goes ahead anyway.

The standing PR body carries a **Packages to release** checklist — untick a changed package to hold
it back from the next release (it is excluded from the version step, never bumped). The workflow must run an update when the
standing PR is edited (the example relays the `edited` event as a dispatch); see the [release taxonomy](./release-taxonomy.md#selection--what-to-act-on-now)
for how this composes with groups and prerequisites, and [CI setup](../packages/release/docs/ci-setup.md)
for the workflow.

### `releasekit standing-pr publish`

Publish packages from a merged standing release PR (reads the manifest from the PR comment). It needs the GitHub variables even with `--pr`. It reads the PR from the GitHub API, not the triggering event, and refuses one that hasn't merged or whose head isn't `ci.standingPr.branch`. It refuses, as retryable, from any commit but the PR's merge commit, which `standing-pr resolve` prints.

| Flag | Type | Default | Description |
|---|---|---|---|
| `--pr <number>` | integer | auto | PR number of the merged standing release PR. When omitted, falls back to the `pull_request` event payload; on a `push`, to the merged standing PR still waiting for its tags, or none; otherwise to the most recently merged standing PR via the GitHub API |

```bash
releasekit standing-pr publish --pr 123
```

### `releasekit standing-pr resolve`

Print the merged standing PR a publish would take and the merge commit to check out for it, as `{ "pr": <number>, "mergeSha": "<sha>" }` in the JSON result's `data`, or `null` when there is nothing to publish. It needs the GitHub variables.

| Flag | Type | Default | Description |
|---|---|---|---|
| `--pr <number>` | integer | auto | PR number of the merged standing release PR. When omitted, the merged standing PR still waiting for its tags |

```bash
releasekit standing-pr resolve --output target.json
```

### `releasekit standing-pr merge`

Merge the open standing release PR. The publish workflow then publishes it, as for a merge in GitHub's UI. A merge made with a workflow's default `GITHUB_TOKEN` doesn't start other workflows, so set `GITHUB_TOKEN` to a personal access token or GitHub App token.

Before merging, it checks the release manifest as `standing-pr publish` does (written by the release bot, valid, override labels unchanged). A refusal posts the [failure report](./troubleshooting.md#the-failure-report) on the PR. It merges only the release-branch commit the manifest describes, so it fails if an update has moved the branch.

```bash
releasekit standing-pr merge
```

---

## `releasekit refresh-after-release`

In standing-pr mode, run it as the last step of a job that releases outside the standing PR. It re-runs
the standing-PR update with `--reconcile`, so the standing PR's manifest doesn't keep listing versions
that were just published. A failure fails the job, including a missing `GITHUB_REPOSITORY` or
`GITHUB_TOKEN`. Outside standing-pr mode it does nothing.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |

```bash
releasekit refresh-after-release
```

---

## `releasekit labels`

Create and reconcile the GitHub labels ReleaseKit relies on (`bump:*`, `channel:*`, `release:*`, configured `scope:*`, and the standing-PR labels). The label names honour `ci.labels` renames and `ci.scopeLabels`; descriptions and colours are canonical.

The repository is resolved from `--repo`, then `GITHUB_REPOSITORY`, then the `origin` git remote. The token is read from `GITHUB_TOKEN`, then `GH_TOKEN`.

### `releasekit labels sync`

Idempotently create every config-implied label that is missing from the repo. Existing labels, matched case-insensitively, are left untouched and never re-requested.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |
| `--repo <owner/repo>` | string | auto | Repository (auto-detected from `GITHUB_REPOSITORY` or the `origin` remote) |
| `--check` | boolean | `false` | Report missing/misnamed labels and exit non-zero **without** making any changes |

`--check` makes no mutations and exits non-zero when any label is missing — wire it into CI to catch the silent typo'd-label failure mode (a mistyped `bump:minor` means nothing releases, with no error).

```bash
releasekit labels sync
releasekit labels sync --check   # CI guard: non-zero exit if labels are missing
```

---

## `releasekit init`

Create a default `releasekit.config.json`, then write `releasekit.versions.json` from the repo's release tags. Review both before the first release, and commit `releasekit.versions.json` on its own: a commit that changes it doesn't count towards a release.

The config step detects whether the project is a monorepo to choose the changelog mode, and sets `publish.npm.access` to `public` when the root package is scoped. It keeps an existing config unless `--force` is passed, which replaces it. The record step reads the config that will be in place: a kept config, or ReleaseKit's defaults for a config `init` writes.

The record step runs either way, and is skipped with a warning in a project that has no package yet. It adds an entry for each versionable package that has none and leaves existing entries alone, so re-running `init` adds a package that joined the repo. A package's entry comes from its highest release tag reachable from `HEAD`, plus its last stable release when that tag is a prerelease. It needs the full history and tags, so it refuses a shallow clone.

The tags' shape comes from `--tag-template`, or else from the default shapes of changesets, lerna, release-it, semantic-release, release-please and ReleaseKit: `@scope/pkg@1.2.3`, `pkg-v1.2.3`, `scope-pkg@v1.2.3`, `v1.2.3` and `1.2.3`. Pass `--tag-template` for tags in a custom format, such as one set in a tool's config, in none of these shapes, or in two of them that give different versions.

Repo-wide tags, such as `v1.2.3`, cover every package. In a monorepo, each package takes the highest one matching its manifest version, so a package that lerna's fixed mode didn't bump keeps its older version. A package is left out, and starts from its manifest, when it has no tag or when its manifest has a different version. A placeholder manifest version (`0.0.0`, or a `0.0.0-` prerelease such as semantic-release's `0.0.0-development`) takes the tag's. `init` lists each entry it wrote with its tag, and each package it left out with the reason. A repo with no release tags gets `{}`.

The config `init` writes keeps the tags' shape, so the first release continues their series: `@scope/pkg@1.2.4` follows `@scope/pkg@1.2.3`. `init` lists each setting it writes with the tags or entries it came from:

| Tags | Settings |
|---|---|
| `v1.2.3` | none |
| `1.2.3` | `versionPrefix: ""` |
| `scope-pkg@v1.2.3` | `packageSpecificTags: true` |
| `@scope/pkg@1.2.3`, `pkg-v1.2.3`, or a `--tag-template` with a package name | `tagTemplate`, `packageSpecificTags: true` |
| any other `--tag-template` | `tagTemplate` |

With per-package tags, `init` also writes `sync: false` when the packages have more than one version (the record's, or the manifest's for a package without an entry), and `includePrivate: true` when a private package has tags, which gives that package an entry. A project whose only packages are private gets `includePrivate: true` from tags of any shape. `includePrivate` takes in every private package, so `skip` then lists the private packages that have no tags. When every package has one version, `sync` stays on and keeps the packages on one version; set `version.sync: false` to version them independently. Remove the tag settings to switch to ReleaseKit's tags, which start a new series, as they do in a repo with no tags in a known shape, or with tags ReleaseKit can't continue: a `tagTemplate` must end with `${version}` and hold no other version. `init` never changes an existing config: it reports where the config differs from what the tags and record show.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-f, --force` | boolean | `false` | Overwrite existing config |
| `--tag-template <template>` | string | — | The tags' shape, in `tagTemplate`'s syntax, such as `release/${unscopedPackageName}/${prefix}${version}` |
| `--labels` | boolean | `false` | Also run `labels sync` to create the required GitHub labels (requires a GitHub token) |

`init` stays a local generator: it never touches the remote unless `--labels` is passed (and even then it falls back to the printed instructions if no token is available).

```bash
releasekit init
releasekit init --tag-template 'release-${version}'  # tags in a shape no tool makes
releasekit init --labels                             # also create the GitHub labels (needs GITHUB_TOKEN)
```

---

## `releasekit version`

Version a package or packages based on configuration and conventional commits. Also available as the standalone `releasekit-version` binary.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | `releasekit.config.json` | Path to config file |
| `-d, --dry-run` | boolean | `false` | Dry run (no changes made) |
| `-b, --bump <type>` | `patch` \| `minor` \| `major` \| `prerelease` | auto | Specify bump type |
| `-p, --prerelease [identifier]` | boolean \| string | - | Create prerelease version |
| `--stable` | boolean | `false` | Graduate prerelease packages to stable without bumping |
| `--allow-first-bump` | boolean | `false` | Apply a bump on a first release with an already-stable manifest, which otherwise fails the run (see [`version.allowFirstBump`](./configuration.md#version)) |
| `-s, --sync` | boolean | config | Use synchronized versioning across all packages |
| `-j, --json` | boolean | `false` | Output results as JSON |
| `--output <path>` | string | stdout | Write the JSON result to a file instead of stdout |
| `-t, --target <packages>` | string | all | Comma-delimited list of package names to target |
| `--include-prerequisites` | boolean | `false` | Also release the changed internal dependencies of `--target` packages (and the rest of their groups) |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |

`--stable` and `--prerelease` are mutually exclusive. `--target` is ignored for single-package repos.

```bash
releasekit version --json --dry-run
```

### Version record

Releases record each package's version in `releasekit.versions.json` at the project root, keyed by package path, in the release commit. An entry holds its `version` and `at`, the commit the release was computed from, and a prerelease entry also holds its last stable release. A package without an entry starts from its manifest. The version step fails in a project without the file; [`releasekit init`](#releasekit-init) writes it.

```json
{
  "packages/core": {
    "name": "@scope/core",
    "version": "2.1.0-next.1",
    "at": "<commit sha>",
    "lastStable": { "version": "2.0.0", "at": "<commit sha>" }
  }
}
```

---

## `releasekit notes`

Generate changelogs and release notes, with optional LLM-enhanced release notes and flexible templating. Also available as the standalone `releasekit-notes` binary. Subcommands: `generate` (default), `auth`, `providers`. See the [LLM providers guide](../packages/notes/docs/llm-providers.md) for provider setup.

### `releasekit notes generate`

Generate changelog from input data (a version-output JSON, read from a file or stdin). This is the default subcommand.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-i, --input <file>` | string | stdin | Input file |
| `--no-changelog` | boolean | - | Disable changelog generation |
| `--changelog-mode <mode>` | `root` \| `packages` \| `both` | config | Changelog location mode |
| `--changelog-file <name>` | string | config | Changelog file name override |
| `--release-notes-dir <dir>` | string | config | Write per-version release-notes files to this directory |
| `--no-release-notes` | boolean | - | Disable release notes generation |
| `-t, --template <path>` | string | config | Template file or directory |
| `-e, --engine <engine>` | `handlebars` \| `liquid` \| `ejs` | config | Template engine |
| `--monorepo <mode>` | `root` \| `packages` \| `both` | config | Shorthand for `--changelog-mode`, which wins when both are set |
| `--llm-provider <provider>` | string | config | LLM provider |
| `--llm-model <model>` | string | config | LLM model |
| `--llm-base-url <url>` | string | config | LLM base URL (for `openai-compatible` provider) |
| `--llm-tasks <tasks>` | string | config | Comma-separated LLM tasks (`enhance`, `summarize`, `categorize`, `release-notes`). `release-notes` is `releaseNotes` in config. They run only when the command writes release notes (`--release-notes-dir` or `notes.releaseNotes.file.dir`) |
| `--no-llm` | boolean | - | Disable LLM processing |
| `--target <package>` | string | all | Filter to a specific package name |
| `--config <path>` | string | auto-discovered | Config file path |
| `--dry-run` | boolean | `false` | Preview without writing |
| `-v, --verbose` | count | `0` | Increase verbosity (repeatable: `-vv`, `-vvv`) |
| `-q, --quiet` | boolean | `false` | Suppress non-error output |

```bash
releasekit version --json | releasekit notes generate --dry-run
```

### `releasekit notes auth <provider>`

Configure the API key for an LLM provider. Keys are saved to `~/.config/releasekit/auth.json`.

| Flag | Type | Default | Description |
|---|---|---|---|
| `--key <key>` | string | prompt | API key (omit to be prompted) |

```bash
releasekit notes auth anthropic --key sk-...
```

### `releasekit notes providers`

List available LLM providers. Takes no flags.

```bash
releasekit notes providers
```

---

## `releasekit publish`

Publish packages to registries with git tagging and GitHub releases. Reads a version-output JSON from a file or stdin. Also available as the standalone `releasekit-publish` binary.

| Flag | Type | Default | Description |
|---|---|---|---|
| `--input <path>` | string | stdin | Path to version output JSON |
| `--config <path>` | string | auto-discovered | Path to releasekit config |
| `--registry <type>` | `npm` \| `cargo` \| `pub` \| `all` | `all` | Registry to publish to |
| `--npm-auth <method>` | `oidc` \| `token` \| `auto` | `auto` | NPM auth method |
| `--dry-run` | boolean | `false` | Simulate all operations |
| `--skip-git` | boolean | `false` | Skip git commit/tag/push, and with it the GitHub Release |
| `--skip-publish` | boolean | `false` | Skip registry publishing |
| `--skip-github-release` | boolean | `false` | Skip GitHub Release creation |
| `--skip-verification` | boolean | `false` | Skip post-publish verification |
| `--json` | boolean | `false` | Output results as JSON |
| `--output <path>` | string | stdout | Write the JSON result to a file instead of stdout |
| `--verbose` | boolean | `false` | Verbose logging |

```bash
releasekit version --json | releasekit publish --dry-run
```

---

## `releasekit-release gate`

The `gate` command — used by the GitHub Action's `gate` mode — checks whether a release should proceed based on PR labels and config. It is exposed on both the `releasekit` and `releasekit-release` binaries (from `@releasekit/release`). `releasekit release` makes the same decision itself (see [Merged-PR labels](#merged-pr-labels)), so run `gate` only when a workflow needs the decision before the release job, e.g. to skip its setup. If the PR lookup fails, `gate` reports `shouldRelease: false` with a reason naming the `pull-requests: read` permission.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-c, --config <path>` | string | auto-discovered | Path to config file |
| `--scope <name>` | string | - | Resolve scope name to target packages from `ci.scopeLabels` config |
| `-j, --json` | boolean | `false` | Output results as JSON |
| `--output <path>` | string | stdout | Write the JSON result to a file instead of stdout |
| `-v, --verbose` | boolean | `false` | Verbose logging |
| `-q, --quiet` | boolean | `false` | Suppress non-error output |
| `--project-dir <path>` | string | `cwd` | Project directory to run commands in |

`gate` exits 0 whether or not a release should proceed; with `--json`, the decision is in `data.shouldRelease`.

```bash
releasekit gate --json            # or, equivalently: releasekit-release gate --json
```

> Most users run `gate` through the [GitHub Action](./action.md) (`mode: gate`) rather than the CLI directly.

## `releasekit-release backfill`

Regenerate release notes for **already-released** versions of one or more packages by reconstructing each version's notes from git history. Each version is rendered through the notes pipeline and written to per-version files (`notes.releaseNotes.file.dir`), to the matching GitHub release bodies (`--update-releases`), or both. Dry-run by default — pass `--apply` to write. Needs at least one output: `notes.releaseNotes.file.dir` set, `--update-releases`, or both. Exposed on both the `releasekit` and `releasekit-release` binaries; the examples below use `releasekit-release`, but `releasekit backfill` is equivalent.

| Flag | Type | Default | Description |
|---|---|---|---|
| `-p, --package <name>` | string | package.json name at `--path` | Package to backfill |
| `--path <dir>` | string | `.` | Package directory. With `sync: false` and no `--path`, a `--package` that names a workspace package uses that package's directory instead |
| `--all` | boolean | `false` | Backfill every package in the workspace (monorepo discovery) |
| `--from <version>` | string | - | Earliest version to backfill (inclusive) |
| `--to <version>` | string | - | Latest version to backfill (inclusive) |
| `--update-releases` | boolean | `false` | Update matching GitHub release bodies via `gh release edit` |
| `--only-missing` | boolean | `false` | With `--update-releases`, skip releases already carrying releasekit notes |
| `--force` | boolean | `false` | With `--update-releases`, overwrite hand-edited release bodies |
| `--no-llm` | boolean | - | Disable LLM processing for a deterministic, zero-cost run |
| `--apply` | boolean | `false` | Apply changes (default: dry-run preview) |
| `-c, --config <path>` | string | auto-discovered | Path to config file |

```bash
# Preview what would be regenerated
releasekit-release backfill --package @scope/pkg --path packages/pkg

# Write the per-version files
releasekit-release backfill --package @scope/pkg --path packages/pkg --apply

# Backfill every package in the workspace
releasekit-release backfill --all --apply

# Update GitHub release bodies, filling only the gaps
releasekit-release backfill --package @scope/pkg --update-releases --only-missing --apply
```

`--all` discovers every package a release would version — npm/JS workspaces, pure-Cargo crates, and pubspec-only Dart/Flutter packages, scoped by `version.packages` — using the version stage's own discovery, and backfills each; packages with no matching tags are skipped. It is mutually exclusive with `--package`. Tags are resolved per package (package-specific) or from the shared global series (sync/single).

With shared tags and `sync: true`, `--all` backfills what a live sync release writes: one set of notes per tag for the whole repository, named after `version.mainPackage` (or `monorepo` without one). With shared tags, `sync: false` and more than one package, it exits with an error, since those packages' releases collide on the same tags.

With `sync: true`, a single package's notes come from every commit in its directory. Otherwise they come from commits to its directory and to any crate or Dart package it versions through `cargo.paths` or `pub.paths` (ignored with `version.groups`), and a nested package's commits count only if it never releases on its own (it's private or outside `version.packages`).

`--update-releases` edits existing releases only (it never creates them) and skips any tag without a release. Backfilled bodies carry a `<!-- releasekit-notes -->` marker. By default a run updates bodies that are empty or carry the marker, and skips any other body as hand-edited unless `--force` is passed. `--only-missing` instead updates only bodies without the marker, so re-runs fill only new gaps.

> **Experimental (#293).** Backfills a single package or, with `--all`, every package a release would version — npm/JS workspaces, pure-Cargo crates, and pubspec-only Dart/Flutter packages. Works with both package-specific tags (`pkg@v1.2.0`, `version.packageSpecificTags: true`) and the global sync/single tag series (`v1.2.0`), and dates each version from its tag's commit date. LLM range caching and the Action surface are planned follow-ups.
