# Recovering from a failed publish

ReleaseKit never rewrites history to undo a failed publish: you either retry the same release or roll forward with the next one. A later run skips versions already on the registry. Don't delete a tag whose version was published.

Start from what you see:

| What you see | Go to |
|---|---|
| A package failed to publish, or the release commit couldn't be pushed | [A partial publish](#a-partial-publish) |
| A direct release pushed its commit, but not its tags | [A failed tag push](#a-failed-tag-push) |
| A standing-PR publish couldn't push its tags | [Retry a standing-PR publish](#retry-a-standing-pr-publish) |
| `standing-pr publish` refused, and nothing was tagged or published | [A refused publish](#a-refused-publish) |
| The release's tag is already on the remote at another commit | [Tag vX.Y.Z already exists on the remote](./troubleshooting.md#tag-vxyz-already-exists-on-the-remote) |

If branch protection or a ruleset rejected a push, fix the workflow's push access first ([Protected branch update failed](./troubleshooting.md#protected-branch-update-failed)), or it fails the same way again.

ReleaseKit also posts a [failure report](#the-failure-report) with the state of each package and the steps for that release. The order in which things are published and pushed is in [Publish order and partial failure](./architecture.md#publish-order-and-partial-failure).

---

## A partial publish

What to do depends on how the release ran:

- **Standing-PR mode:** the merge already put the version commit on `main`. [Retry with `release:retry`](#retry-a-standing-pr-publish).
- **Direct release, batch mode** (one shared tag): nothing was pushed, and the version commit is still local to the failed run. [Re-run it](#retry-a-direct-release): once every package is published, the run pushes the branch and tags and creates the GitHub Releases.
- **Direct release, per-package mode** (each update has its own tag): if nothing was pushed, [re-run it](#retry-a-direct-release). Otherwise the release commit and the tags of the packages that published are already on the remote, with no GitHub Release, so roll forward with the next release. It bumps a package only once it has new commits, so a package that didn't publish needs a commit in its path first.

### Retry a standing-PR publish

Add the **`release:retry`** label (configurable via `ci.labels.retry`) to the **merged** standing PR. On any other PR the label does nothing. In the [example workflow](../examples/ci/standing-pr/standing-pr.yml):

1. The `relay` job checks the label and the PR, then dispatches the workflow on `main` with the PR's number. Its guard hardcodes the label name, because workflow `if` expressions can't read the config. If you rename the label, update the guard and the `release` job's step that removes the label.
2. The `release` job checks out the PR's merge commit, publishes the packages that didn't land, then pushes tags and creates GitHub Releases. It removes the label, so re-apply it to retry again.
3. The `reconcile` job rebuilds the open standing PR now the release's tags exist.

To retry without the label, run the workflow on `main` with the PR's number as its `pr` input. In your own workflow, run `standing-pr publish --pr <number>` from the PR's merge commit.

A successful retry marks the failure report resolved and clears the [supersede warning](#the-supersede-warning).

### Retry a direct release

Use GitHub's **"Re-run failed jobs"** on the failed workflow run. A release triggered by `workflow_run` skips on a re-run once the branch has moved past the commit its CI run tested; dispatch the release workflow instead ([merged-PR labels](./cli.md#merged-pr-labels)).

If the release commit's push was rejected because the branch moved during the run, a re-run starts from the old commit and is rejected too. Start a new release run from the branch's tip instead, with the bump and scope the PR's labels asked for, since a dispatched run ignores labels. If it computes the same version, packages already on the registry are skipped: changes merged since the failed run are in that version's changelog, but not in the published package.

### If you don't retry

The release commit recorded the failed versions in `releasekit.versions.json`, so later releases count each package's commits from there. A package that didn't publish stays unpublished until it has new commits; its next release then bumps on top of the unpublished version (a failed 1.3.0 is followed by 1.3.1 or 1.4.0), and its changelog lists only the newer commits. Until then, packages that depend on the unpublished version may not install, so retry rather than wait.

---

## A failed tag push

In a direct release, in either mode, the branch is pushed before the tags. If the tag push fails, the release commit is on the remote without its tags. A re-run fails every time, because its new release commit can't be pushed over this one.

Roll forward with the next release; this version gets no GitHub Release. Before that release, restore the tags with the commands from the failure report, so its changelog can link back to this one.

In per-package mode, the packages after the failed push weren't published. Each needs a commit in its path before a release publishes it.

---

## A refused publish

Before it creates a tag or publishes anything, `standing-pr publish` checks the merged standing PR's manifest: the release bot wrote it and nobody else made its latest edit, it parses, its override labels still match the PR, the merger has the required permission (`ci.standingPr.authorization`), and it matches the merged source. If a check fails, the publish refuses. The version bumps and changelogs are on `main` from the merge, but nothing is tagged or published. It reads the PR from the GitHub API, whatever triggered it, and refuses a PR that hasn't merged or isn't the standing PR without posting a report there.

The refusal posts the failure report on the PR, with 0 packages published and the reason, unless the PR already has a report from an earlier publish attempt. The report says whether a retry can help. It usually can't, because a retry reads the same manifest and merged commit. The exceptions, which you can [retry](#retry-a-standing-pr-publish):

- **GitHub couldn't be read,** or didn't give the PR's merge commit: retry once the API is reachable.
- **The run wasn't on the PR's merge commit:** check that commit out, then retry.

If the report says retrying won't help, restore `releasekit.versions.json` and the changelogs to their state before the refused release, in a commit of its own:

```sh
git restore --source=<release commit>^ --staged --worktree -- releasekit.versions.json ':(glob)**/CHANGELOG.md'
```

Use your changelog file's name if `changelog.file` sets another. For a package the refused release was the first release of, restore its manifest too: with no entry, its version starts from the manifest, which already holds the refused version.

Don't revert the rest of the release commit. Nothing of the release was published, so the next standing PR computes those versions again.

`standing-pr merge`, `release --from-draft` and a `release` refused under `enforceMergeAuthor` post the same report on the standing PR, the draft issue or the merged PR, with the recovery for that path. A refused merge put nothing on `main`, so it raises no supersede warning.

---

## The failure report

When a publish fails or is refused, ReleaseKit posts a **failure report** so the state is visible outside the workflow logs. Where it lands depends on the release mode:

- **Standing-PR mode:** a comment on the merged standing PR whose manifest drove the publish.
- **Direct or label mode:** a comment on the merged feature PR that triggered the release.
- **Manual dispatch (no PR):** the workflow step summary.

The report contains a per-package ledger (✅ published / ⏭ skipped / ❌ failed / ⏸ not attempted), the stage that failed and its error, and recovery instructions for the mode. A repeated failure updates the same report, and a later successful run flips it to **resolved**.

## The supersede warning

Until a partially published or refused release is resolved, the **next** standing PR's body and the release preview carry a warning such as:

> ⚠️ **Previous release v0.24.0 is partially published** (2/4 packages on the registry). Retry it via `release:retry` on the merged standing PR (#42) to publish its versions. …

The warning comes from the most recently merged standing PR, so it shows until a retry succeeds or the next standing PR merges. After a refused publish that can't be retried, it says to restore the record instead.
