# Troubleshooting

Each section below covers a specific failure mode. Search for the exact message text you see in your logs to find the relevant entry.

---

## Version stage

### No relevant commits found for X since Y, skipping version bump

**Symptom:** The version stage logs `No relevant commits found for <package> since <tag>, skipping version bump` and exits with code 0.

**Cause:** There are commits since the tag, but none triggers a bump under the configured preset. With `conventionalcommits` (the default), only `feat`, `fix`, `perf`, `revert` and breaking changes do; `chore`, `docs`, `refactor`, `test`, `ci` and similar don't.

**Fix:** Either (a) add a releasable commit, (b) force a bump with `--bump patch`, or (c) set `"preset": "angular"`, which releases at least a patch for any commit. Confirm which commits exist with `git log <tag>..HEAD --oneline`.

---

### No new commits found for X since Y, skipping version bump

**Symptom:** The version stage logs `No new commits found for <package> since <tag>, skipping version bump` and exits with code 0.

**Cause:** No commit since the tag touches the package's directory or a crate or Dart package it versions through `cargo.paths` or `pub.paths`. A nested package's commits count only if it never releases on its own (it's private or outside `version.packages`). In sync mode every commit in the workspace counts.

**Fix:** None needed if nothing changed. Otherwise list the commits with `git log <tag>..HEAD --oneline -- <package-dir>`, adding any `cargo.paths` or `pub.paths` directories and a `':(exclude)<dir>'` for each nested package that releases on its own. Check that `<tag>` is the release you expect.

---

### No packages found in workspace

**Symptom:** The version stage fails with `No packages found in workspace`.

**Cause:** No package is left to version. Usually `version.packages` matches nothing, `--target` names a package that doesn't exist, or every npm package is private (`"private": true`) and `version.includePrivate` is off. The `Discovered N NPM, …` line above it counts packages before those filters.

**Fix:** Check `version.packages` in `releasekit.config.json`: each entry is a package name, a glob over names (`"@myorg/*"`) or a directory pattern (`"packages/*"`). Omit it to version every package. Run with `--verbose` to see each package found and skipped.

---

### This project has no releasekit.versions.json

**Symptom:** The version step fails with `This project has no releasekit.versions.json. Run releasekit init to write it`.

**Cause:** The version step reads each package's last release from the [version record](./cli.md#version-record), and the project doesn't have one.

**Fix:** Run `releasekit init`. It writes the record with an entry for each package it finds a release tag for, from ReleaseKit or the tool you're adopting it from; pass `--tag-template` for tags in another shape, such as the template `version.baselineTagTemplate` set. Check the entries, then commit the file on its own.

---

### The version step needs the full history and tags

**Symptom:** The version step fails with `The version step needs the full history and tags, and this is a shallow clone`.

**Cause:** `actions/checkout` fetches one commit by default. ReleaseKit needs the commits since each package's last release.

**Fix:** Set `fetch-depth: 0` on the checkout step:

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0
```

---

## Notes stage

### Falling back to non-LLM release notes

**Symptom:** The notes stage warns `LLM setup failed: …`, such as `OpenAI API key not configured`, then `Falling back to non-LLM release notes`. With Ollama Cloud, a missing key instead fails each request, with `OLLAMA_API_KEY is not set` in the warning. The release continues with notes built from the commits.

**Cause:** The job that writes the notes has no API key for the configured provider, or the provider's settings are incomplete.

**Fix:** Pass the secret to the job that runs the notes stage. In the standing-PR workflow that's the `release` and `immediate` jobs, plus `update` and `reconcile` if you use the `release:preview-notes` label:

```yaml
- run: pnpm exec releasekit standing-pr publish
  env:
    GITHUB_TOKEN: ${{ github.token }}
    OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
    # or ANTHROPIC_API_KEY / OLLAMA_API_KEY depending on notes.releaseNotes.llm.provider
```

See the [standing-PR example](../examples/ci/standing-pr/standing-pr.yml) for the full workflow, and [ci-setup.md — Standing Release PR](../packages/release/docs/ci-setup.md#standing-release-pr) for the secrets table.

---

### LLM provider request timed out

**Symptom:** The notes stage warns `<provider> request timed out: nothing received for 60000ms` and falls back to unenhanced entries.

**Cause:** The provider sent nothing for `notes.releaseNotes.llm.options.timeout` (default 60 000 ms) on every retry: it stalled before its first token or mid-response. A slow response that keeps streaming never times out. Common triggers are an overloaded or unreachable endpoint, or a local model that takes longer than the timeout to load or to read a large prompt.

**Fix:** Check the provider's status. If it is healthy but slow to start responding, increase the timeout in config:

```json
{
  "notes": {
    "releaseNotes": {
      "llm": {
        "options": { "timeout": 120000 }
      }
    }
  }
}
```

Also consider reducing `llm.concurrency` (default `5`) if the provider rate-limits concurrent requests, or switching to a faster model for the initial categorise pass.

---

### Release notes list everything under "General"

**Symptom:** Some or all entries are under a **General** heading with their original wording, and the log warns that an LLM task `failed` for them.

**Cause:** The request for those entries failed, or the model's reply didn't match the expected format, on every attempt. With both `enhance` and `categorize` on, entries are sent in batches of 30, so one bad batch affects only its own entries. With `categorize` alone they are sent together, so one failure affects them all.

**Fix:** The warning has the error. Fix the provider problem it names, or try a more capable model if the replies don't validate. To see what was sent, set `RELEASEKIT_DEBUG=1`; it prints each request's messages, PR bodies included, so don't leave it on in public CI logs. If entries land in the wrong categories instead, reword the `description` fields in `notes.releaseNotes.llm.categories` or add `prompts.instructions.categorize`.

---

### Release notes thank a maintainer as an outside contributor

**Symptom:** With `contributors` set, releases made in CI thank an org member on every entry.

**Cause:** Their org membership is private. GitHub reports them as `CONTRIBUTOR` to a token that can't see it, including a workflow's `GITHUB_TOKEN`.

**Fix:** Have them make their membership public, or add them to [`notes.releaseNotes.contributors.exclude`](./configuration.md#notesreleasenotescontributors), which also leaves them out of the contributors list.

---

### Template path not found

**Symptom:** The notes stage warns `Failed to write changelog: Template path not found: <path>`, or the same for release notes. The release continues without them.

**Cause:** `notes.changelog.templates.path` or `notes.releaseNotes.templates.path` names a file or directory that doesn't exist. Relative paths are resolved from the directory the command runs in, or from `--project-dir`.

**Fix:** Correct the path, or remove the `templates` block to use the built-in renderer. See the [templates guide](../packages/notes/docs/templates.md) for the files a template directory needs.

---

## Publish stage

### Transient registry error during publish (auto-retried)

**Symptom:** The publish logs `Transient publish error for <pkg>@<version> (attempt N/3), retrying in <ms>ms` and then either succeeds or, after the attempts are exhausted, fails the stage with the original registry error.

**Cause:** A short-lived registry or network blip — HTTP 5xx, `ETIMEDOUT`, `ECONNRESET`, or `EAI_AGAIN` — interrupted the publish.

**Fix:** No action required when it recovers. releasekit auto-retries transient errors per package up to **2 times** (3 attempts total) with exponential backoff before failing. The attempt count is recorded in the per-package publish result. Permanent errors (auth, missing scope/package, validation) are **not** retried and still fail fast. If the retries are exhausted, the final error shown is the real registry error — check the registry status page, then re-run the release. Re-running is safe: a version that already landed is detected and skipped rather than re-published. If the failure left a release partially published, see [Recovering from a failed publish](#recovering-from-a-failed-publish).

---

### Publish waits on a rate limit

**Symptom:** The publish logs `crates.io rate-limited the publish of <pkg>@<version>. Waiting 1m before retrying.` and pauses.

**Cause:** The registry answered `429`. This is most common on crates.io when a release has many crates, above all new ones.

**Fix:** None needed if it recovers. releasekit waits as long as the registry asks, or else 1 minute, doubling each time. After 30 minutes of waiting in total, the run fails with the registry's error. Re-running it later is safe: versions that already landed are skipped.

If a release needs longer, raise [`publish.maxRateLimitWait`](./configuration.md#publish) and check that the job's `timeout-minutes` allows for it. During a long wait:

- **GitHub App token:** it expires after an hour, so a longer run can't push its tags with one.
- **Standing-PR mode:** keep the whole publish under 2 hours. After that, a standing-PR update stops waiting for it and can bump its versions again.
- **Direct release:** don't merge to the release branch, or the run's final push is rejected.

---

### npm authentication: `No NPM authentication method detected` or `ENEEDAUTH`

**Symptom:** The publish stage fails with `No NPM authentication method detected`, or npm fails with `code ENEEDAUTH`.

**Cause:**

- **`No NPM authentication method detected`:** the job has neither `id-token: write` nor a token in `NODE_AUTH_TOKEN` or `NPM_TOKEN`.
- **`ENEEDAUTH`:** npm rejected the method in use. With OIDC, the package has no trusted publisher on npmjs.com for this workflow, or the npm version is too old for trusted publishing. With a token, it's missing, expired or lacks publish access.

**Fix:** For OIDC trusted publishing (recommended), ensure `id-token: write` is in workflow permissions and that each package has a trusted publisher configured at npmjs.com. See [ci-setup.md — npm OIDC Trusted Publishing](../packages/release/docs/ci-setup.md#npm-oidc-trusted-publishing-recommended) for the full setup. For token-based publishing, set:

```yaml
env:
  NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

---

### Tag vX.Y.Z already exists on the remote

**Symptom:** The publish stage fails with `Tag vX.Y.Z already exists on origin at a different commit` when creating git tags, or a standing-PR publish fails with `Can't tag this release at <sha>: vX.Y.Z is at <sha> on the remote`.

**Cause:** The remote already has the tag at another commit, so that version was released before. Tags are created locally before publishing; a local tag that isn't on the remote, such as one a failed batch run left behind, is replaced instead.

**Fix:** Raise the version in `releasekit.versions.json` to at least the last released one, then release again; the next release bumps past it. A retry, or a release from the same record, computes the same version and fails the same way. Don't delete or move the remote tag; `git ls-remote --tags origin` shows where each tag points.

With `git.push` off, the remote isn't checked, so a local tag at another commit fails with `Tag vX.Y.Z already exists at a different commit`. If that tag was never pushed, delete it (`git tag -d vX.Y.Z`) and re-run `publish` with the original version output.

---

### GitHub release already exists for tag X

**Symptom:** The publish stage logs `GitHub release already exists for tag <tag>` and continues without error.

**Cause:** This is expected behaviour on a re-run. releasekit detects the existing GitHub release and skips creation idempotently. No action is required.

**Fix:** No action required. If you need to update the release body, edit it directly in the GitHub UI.

---

### cargo publish: failed to verify package tarball

**Symptom:** `cargo publish` fails with `failed to verify package tarball` or a similar build-verification error.

**Cause:** Cargo runs a fresh build inside a temporary directory as part of the publish verification step. This can fail if the package depends on files outside the published tree, uses build scripts that require local tooling, or has workspace path dependencies.

**Fix:** As a workaround, set `publish.cargo.noVerify: true` in config:

```json
{
  "publish": {
    "cargo": { "noVerify": true }
  }
}
```

This passes `--no-verify` to `cargo publish`, which skips the tarball rebuild. The package is still published as built — it is the verification step that is skipped, not compilation. Prefer fixing the underlying cause (usually missing `include` entries in `Cargo.toml`) over leaving `noVerify` enabled long-term.

---

### CARGO_REGISTRY_TOKEN not set

**Symptom:** `cargo publish` fails with an authentication error, or the publish stage logs `CARGO_REGISTRY_TOKEN not set`.

**Cause:** The `CARGO_REGISTRY_TOKEN` environment variable is not present. Unlike npm, crates.io does not support OIDC or short-lived tokens — a long-lived API token is required.

**Fix:** Generate a token at [crates.io/settings/tokens](https://crates.io/settings/tokens), add it as a repository secret, and pass it to the publish step:

```yaml
env:
  CARGO_REGISTRY_TOKEN: ${{ secrets.CARGO_REGISTRY_TOKEN }}
```

There is no OIDC equivalent for crates.io at this time.

---

### Protected branch update failed

**Symptom:** The publish stage fails pushing the release commit or a tag with GitHub's `GH006: Protected branch update failed` or `GH013: Repository rule violations found`.

**Cause:** Branch protection or a ruleset blocks the workflow's direct push. In batch mode the packages are already on the registry by then: see [Recovering from a failed publish](#recovering-from-a-failed-publish).

**Fix:** Push as an actor on the rule's bypass list:

- **GitHub App:** pass its token to the action's [`github-token` input](./action.md#required-permissions-and-env).
- **Deploy key:** pass it to the action's `ssh-key` input.
- **`github-actions[bot]`:** needs no token, but the bypass applies to every workflow in the repo. See [Workflow token approvals](../packages/release/docs/ci-setup.md#workflow-token-approvals).

If your workflow does its own checkout, give `actions/checkout` the token or key: git uses the credentials it stored, even when [`git.httpsTokenEnv`](./configuration.md#git) names another token.

A [standing PR](../packages/release/docs/ci-setup.md#standing-release-pr) avoids pushing the release commit, since it arrives by merge.

---

### husky pre-push hook failed

**Symptom:** The publish stage fails pushing the release because a pre-push hook, such as husky's, exits with a non-zero code.

**Cause:** The push runs the repository's pre-push hook. `git.skipHooks` covers the release commit only, not the push.

**Fix:** Turn husky off for the release step:

```yaml
- run: pnpm exec releasekit release
  env:
    HUSKY: 0
```

---

## General CI patterns

### A `workflow_run` release is skipped

**Symptom:** A workflow using `workflow_run` as its trigger never starts, or starts and skips its job, after the upstream workflow was cancelled.

**Cause:** `workflow_run` fires for a cancelled run too, with `conclusion: cancelled`, so a job guarded by `conclusion == 'success'` skips. A push to `main` that cancels the previous push's CI run (`cancel-in-progress: true`) causes this.

**Fix:** Use per-SHA concurrency groups on push events so sequential main-branch pushes do not cancel each other:

```yaml
concurrency:
  group: ci-${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.sha }}
  cancel-in-progress: true
```

See [ci-setup.md — CI concurrency caveat](../packages/release/docs/ci-setup.md#lifecycle-and-edge-cases) for the full explanation.

---

### Release runs but does nothing / exits with code 0

**Symptom:** The release workflow completes successfully but no version is bumped, no tag is created, and no publish occurs.

**Cause:** Common cases:

- **Label trigger mode:** the merged PR has no `bump:*` or `release:graduate` label. The log says `Not releasing: No release labels found`.
- **Commit mode:** no commit since the last release is a releasable type under the preset.
- **Either mode:** the HEAD commit's subject contains a `release.ci.skipPatterns` entry, wherever in the subject. Earlier commits aren't checked. The log says `Skipping release: commit message matches skip pattern`.

**Fix:** In label mode, ensure the merged PR carries a `bump:patch`, `bump:minor`, or `bump:major` label. In commit mode, confirm releasable commits (`feat:`, `fix:`) exist since the package's last release with `git log <at>..HEAD --oneline -- <package dir>`, where `<at>` is its entry's `at` in `releasekit.versions.json`; commits that change that file don't count. Run with `--dry-run --verbose` to see the commit analysis without making changes.

---

### Release fails: `Could not look up the PR`

**Symptom:** `releasekit release` fails with `Could not look up the PR for <sha>`, naming `pull-requests: read`.

**Cause:** The workflow token can't list the PRs for a commit. An explicit `permissions:` block without `pull-requests` denies it.

**Fix:** Add `pull-requests: read` to the release job's permissions. `releasekit gate` reports the same failure as `shouldRelease: false`.

---

### Standing PR not appearing despite merges

**Symptom:** Commits land on `main` but the standing PR is never created or updated.

**Fix:** See the troubleshooting table in [ci-setup.md — Standing Release PR: Troubleshooting](../packages/release/docs/ci-setup.md#troubleshooting). The table covers the four most common causes in order of likelihood.

---

### Graduation rows don't appear after a release

**Symptom:** A prerelease shipped from the standing PR, but no standing PR offers to graduate it until another commit lands on `main`.

**Cause:** The workflow has no post-publish reconcile step, or runs it only after releases that bypass the standing PR. The release's own push to `main` is a release commit, which `standing-pr update` skips.

**Fix:** Run `standing-pr update --reconcile` (or `refresh-after-release`) after the standing-PR publish too, as the [example's `reconcile` job](../examples/ci/standing-pr/standing-pr.yml) does. See [Graduation rows](../packages/release/docs/ci-setup.md#label-semantics-in-standing-pr-mode).

---

## Multi-package coordination

Background for all of these: the [release taxonomy](./release-taxonomy.md) (groups vs. prerequisites vs. selection).

### A whole group released when I only changed one package

**Symptom:** Touching one member of a `version.groups` set released the entire set.

**Cause:** This is by design for **atomic** groups. `fixed` releases all members at a shared version on any change; `independent` releases only changed members but expands a target to the whole group so it never ships partially. Targeting one member (a `scope:*` label or `--target`) pulls in the group.

**Fix:** If members should *not* move together, they aren't a group — use `linked` (shared version, changed-only) only if they share a version line, or drop the group entirely and rely on per-package versioning plus `--include-prerequisites` for dependency coupling.

### A changed dependency wasn't released alongside its dependent

**Symptom:** You released package A, but its changed internal dependency B stayed at its old version, so A resolves against an unpublished B.

**Cause:** Prerequisites are **opt-in**. A plain target releases only the targeted packages; the changed transitive dependency is not pulled in automatically.

**Fix:** Add `--include-prerequisites` (`releasekit version`/`release`/`standing-pr update`) or, in standing-pr mode, the `release:with-prerequisites` label on the standing PR. B then publishes first, at its own commit-driven bump. If A and B should *always* ship together regardless of which changed, declare them a group instead.

### Unticking a package in the standing PR did nothing

**Symptom:** You unticked a package in the **Packages to release** checklist, but the release still includes it (or the body re-ticks it).

**Cause:** Usually the workflow is missing the `edited` trigger or the relay that dispatches its update, so the body edit never re-runs `standing-pr update`. Two other cases re-tick by design: the package is a **lockstep** (`fixed`/`linked`) group member (can't be held back individually), or the release is **sync** (atomic — no checklist applies).

**Fix:** Add `edited` to the workflow's `pull_request: types`, and the `relay` job with its `sender.type != 'Bot'` guard (see [`examples/ci/standing-pr`](../examples/ci/standing-pr/standing-pr.yml)). Confirm the `<!-- rk-sel:… -->` marker comments are intact — the selection is read from those, never the visible text.

---

## Recovering from a failed publish

A publish run can fail partway through: some packages reach the registry, the next one errors, and the run stops. ReleaseKit never rewrites history to undo that. Already-published versions are skipped on a later run. Do not delete a tag for a version that was published.

What was pushed depends on the mode. The order is in [Publish order and partial failure](./architecture.md#publish-order-and-partial-failure).

- **Batch mode** (one shared tag): nothing is pushed. In a direct release the version commit is still local. Re-run; packages already on the registry are skipped, then the branch, tags, and GitHub Releases are pushed.
- **Per-package mode** (each update has its own tag): the release commit and the tags of packages that published are already on the remote. No GitHub Release was created. Roll forward, and don't delete those tags. The next release bumps a package only once it has new commits, so a package that didn't publish needs a commit in its path before a release publishes it.
- **A tag push failed after the branch push** (direct release, either mode): the release commit is on the remote, but its tags are not. A re-run fails every time, because its new release commit can't be pushed over this one. Roll forward with the next release; this version gets no GitHub Release. Before that release, restore the tags with the commands from the failure report, so its changelog can link back to this one.
- **Standing-PR mode:** the merge already put the version commit on `main`. Add `release:retry` to the merged standing PR (below). Do not delete a tag whose version was published. A [refused publish](#a-refused-publish) is different.

### The failure report

On a partial-publish failure or a [refused publish](#a-refused-publish), ReleaseKit posts a **failure report** so the state is visible outside the workflow logs. Where it lands depends on the release mode:

- **Standing-pr mode** — a comment on the merged standing PR whose manifest drove the publish.
- **Direct / label mode** — a comment on the merged feature PR that triggered the release.
- **Manual dispatch (no PR)** — the workflow step summary.

The report contains a per-package ledger (✅ published / ⏭ skipped / ❌ failed / ⏸ not attempted), the stage that failed and its error, mode-appropriate recovery instructions, and a note that retrying is safe. The comment is idempotent: a repeated failure updates the same report, and a later successful run flips it to **resolved**.

### Recovery path 1 — retry (reconcile the same release)

Re-run when the failed run was batch mode or a standing-PR publish. The publish path skips versions already on the registry. In batch mode the retry then pushes the branch, tags, and GitHub Releases. In per-package mode the commit and earlier tags are already on the remote — roll forward instead of trying to undo them.

- **Standing-pr mode:** add the **`release:retry`** label to the merged standing PR. A workflow validates that the PR is a merged standing PR, dispatches the manifest-driven publish for it, and removes the label — so each application is exactly one retry and you can re-apply the label to retry again. (Applying it to a non-standing or unmerged PR is a no-op: the workflow leaves a comment explaining why and removes the label.) Equivalently, dispatch the release workflow yourself targeting the merged standing PR (`standing-pr publish --pr <number>`, from its merge commit). The label name is configurable via `ci.labels.retry`.
- **Direct / label mode:** use GitHub's **"Re-run failed jobs"** on the failed workflow run, unless the branch push landed (above). A release triggered by `workflow_run` skips on a re-run once the branch has moved past the commit its CI run tested; dispatch the release workflow instead ([merged-PR labels](./cli.md#merged-pr-labels)).

A successful retry marks the failure report resolved and clears the supersede warning described below.

### If you don't retry

The release commit recorded the failed versions in `releasekit.versions.json`, so later releases count each package's commits from there. A package that didn't publish stays unpublished until it has new commits; its next release then bumps on top of the unpublished version (a failed 1.3.0 is followed by 1.3.1 or 1.4.0), and its changelog lists only the newer commits. Until then, packages that depend on the unpublished version may not install, so retry rather than wait. In per-package mode, tags for packages that did publish are already on the remote; leave them.

### The supersede warning on the next standing PR

So a failed publish does not silently fade away, ReleaseKit warns while a partially-published or refused release remains unresolved. The **next** standing PR's body and the release preview include a block such as:

> ⚠️ **Previous release v0.24.0 is partially published** (2/4 packages on the registry). Retry it via `release:retry` on the merged standing PR (#42) to publish its versions. Until then, a package that didn't publish stays unpublished, and a later release only bumps it once it has new commits, so packages that depend on it may not install. Do not delete tags for versions that were published.

The warning comes from the most recently merged standing PR, so it shows until a retry succeeds or the next standing PR merges. After a refused publish that can't be retried, it says to restore the record instead.

### A refused publish

Before it creates a tag or publishes anything, `standing-pr publish` checks the merged standing PR's manifest: the release bot wrote it and nobody else made its latest edit, it parses, its override labels still match the PR, the merger has the required permission (`ci.standingPr.authorization`), and it matches the merged source. If a check fails, the publish refuses. The version bumps and changelogs are on `main` from the merge, but nothing is tagged or published. It reads the PR from the GitHub API, whatever triggered it, and refuses a PR that hasn't merged or isn't the standing PR without posting a report there.

The refusal posts the failure report on the PR, with 0 packages published and the reason, unless the PR already has a report from an earlier publish attempt. Retrying won't help, because a retry reads the same manifest and merged commit. The exceptions are a PR that couldn't be read from the GitHub API, or whose merge commit is unknown; retry those once the API is reachable. The report says which applies.

If the report says retrying won't help, restore `releasekit.versions.json` and the changelogs to their state before the refused release, in a commit of its own:

```sh
git restore --source=<release commit>^ --staged --worktree -- releasekit.versions.json ':(glob)**/CHANGELOG.md'
```

Use your changelog file's name if `changelog.file` sets another. For a package the refused release was the first release of, restore its manifest too: with no entry, its version starts from the manifest, which already holds the refused version.

Nothing of the release was published, so the next standing PR computes those versions again. Don't delete tags or revert the rest of the release commit.

`standing-pr merge`, `release --from-draft` and a `release` refused under `enforceMergeAuthor` post the same report on the standing PR, the draft issue or the merged PR, with the recovery for that path. A refused merge put nothing on `main`, so it raises no supersede warning.

---

## Debugging tools

releasekit ships three flags useful for diagnosing issues:

**`--dry-run`** — runs the full pipeline without writing files, creating tags, pushing to remote, or publishing to any registry. Use this to confirm what a release would do before enabling it. Log lines for skipped actions start with `[DRY RUN]`.

**`--verbose`** — emits internal decision logs: which commits were found and classified, which packages were discovered, and which version each one gets. LLM requests need `RELEASEKIT_DEBUG=1` instead. Use this when the tool exits cleanly but produces an unexpected result.

**`--json`** — emits structured JSON on stdout. Useful for piping between stages or for scripted inspection. The result is wrapped in an envelope whose `schemaVersion` changes only on a breaking change to its shape (see the [JSON output contract](./cli.md#json-output-contract)).

**In CI logs:** expand the failing step to see the full output. Look for `[DRY RUN]` to confirm dry-run mode is active, and check for `[WARN]` lines that may indicate soft failures (such as a failed LLM setup) that did not abort the run but produced degraded output.
