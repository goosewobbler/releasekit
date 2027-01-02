# Recovering from a failed publish

When a publish fails or is refused, ReleaseKit posts a [failure report](#the-failure-report). Start there: it shows what was published and gives the steps for that release. This page explains those steps.

ReleaseKit never rewrites history to undo a failed publish: you either retry the same release or roll forward with the next one. A retry skips versions already on the registry. Don't delete a tag whose version was published.

---

## Retry or roll forward

Fix the cause first. Unless the report says retrying won't help, the next step depends on whether the release commit reached the remote ([publish order](./architecture.md#publish-order-and-partial-failure)):

- **Standing-PR mode:** the merge already put it on `main`. [Retry with `release:retry`](#retry-a-standing-pr-publish).
- **Direct release, commit not pushed:** [re-run it](#retry-a-direct-release).
- **Direct release, commit pushed:** [roll forward](#roll-forward). A re-run fails every time, because its new release commit can't be pushed over this one.

### Retry a standing-PR publish

Add the **`release:retry`** label (configurable via `ci.labels.retry`) to the **merged** standing PR. On any other PR the label does nothing. In the [example workflow](../examples/ci/standing-pr/standing-pr.yml):

1. The `relay` job checks the label and the PR, then dispatches the workflow on `main` with the PR's number. Its guard hardcodes the label name, because workflow `if` expressions can't read the config. If you rename the label, update the guard and the `release` job's step that removes the label.
2. The `release` job checks out the PR's merge commit, publishes the packages that didn't land, then pushes tags and creates GitHub Releases. It removes the label, so re-apply it to retry again.
3. The `reconcile` job rebuilds the open standing PR once the release's tags exist.

To retry without the label, run the workflow on `main` with the PR's number as its `pr` input. In your own workflow, run `standing-pr publish --pr <number>` from the PR's merge commit.

A successful retry marks the failure report resolved and clears the [supersede warning](#the-supersede-warning).

### Retry a direct release

Use GitHub's **"Re-run failed jobs"** on the failed workflow run. A release triggered by `workflow_run` skips on a re-run once the branch has moved past the commit its CI run tested; dispatch the release workflow instead ([merged-PR labels](./cli.md#merged-pr-labels)).

### Roll forward

Run the next release as usual; this version gets no GitHub Release. If the report lists tags to restore, restore them first, so the next changelog can link back to this one.

### Packages that didn't publish

If you roll forward or don't retry, a package that didn't publish stays unpublished until it has new commits. The release commit recorded its version in `releasekit.versions.json`, so later releases count commits from there. Its next release then bumps on top of the unpublished version (a failed 1.3.0 is followed by 1.3.1 or 1.4.0), and its changelog lists only the newer commits. Until then, packages that depend on the unpublished version may not install, so retry if you can.

---

## A refused publish

Before it tags or publishes anything, `standing-pr publish` checks that the release manifest can be trusted ([Manifest integrity](../packages/release/docs/standing-pr.md#manifest-integrity)), that the PR's override labels still match it, and that the merger has the required permission (`ci.standingPr.authorization`). If a check fails, it refuses. The version bumps and changelogs are on `main` from the merge, but nothing is tagged or published. It also refuses a PR that hasn't merged or isn't the standing PR, without posting a report there.

The refusal posts the failure report on the PR, with 0 packages published and the reason, unless the PR already has one from an earlier attempt. The report says whether a retry can help. It usually can't, because a retry reads the same manifest and merged commit.

If the report says retrying won't help, restore `releasekit.versions.json` and the changelogs to their state before the refused release, in a commit of its own:

```sh
git restore --source=<release commit>^ --staged --worktree -- releasekit.versions.json ':(glob)**/CHANGELOG.md'
```

Use your changelog file's name if `changelog.file` sets another. If this was a package's first release, restore its manifest too: with no entry in the record, its version starts from the manifest, which already holds the refused version.

Don't revert the rest of the release commit. Nothing was published, so the next standing PR computes those versions again.

`standing-pr merge`, `release --from-draft` and a `release` refused under `enforceMergeAuthor` post the same report on the standing PR, the draft issue or the merged PR, with the recovery for that path. A refused merge put nothing on `main`, so it raises no supersede warning.

---

## The failure report

Where the report is posted depends on the release:

- **Standing-PR mode:** a comment on the merged standing PR.
- **Direct release:** a comment on the merged PR that triggered it.
- **Manual dispatch (no PR):** the workflow step summary.

It lists each package's status (✅ published / ⏭ skipped / ❌ failed / ⏸ not attempted), the stage that failed and its error, and the recovery steps. A repeated failure updates the same report, and a later successful run flips it to **resolved**.

## The supersede warning

Until a partially published or refused release is resolved, the **next** standing PR's body and the release preview carry a warning such as:

> ⚠️ **Previous release v0.24.0 is partially published** (2/4 packages on the registry). Retry it via `release:retry` on the merged standing PR (#42) to publish its versions. …

The warning comes from the most recently merged standing PR, so it shows until a retry succeeds or the next standing PR merges. After a refused publish that can't be retried, it says to restore the record instead.
