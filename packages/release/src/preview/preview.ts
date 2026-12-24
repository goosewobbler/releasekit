import type { CIConfig } from '@releasekit/config';
import { configuredRefsMode, loadCIConfig, loadConfig } from '@releasekit/config';
import { type ChangelogRefsMode, info, success, warn } from '@releasekit/core';
import type { Forge } from '@releasekit/forge';
import { createGitCli } from '@releasekit/git';
import { renderSupersedeWarning } from '../failure-report/failure-report.js';
import { detectUnresolvedFailure } from '../failure-report/post.js';
import { getHeadParents } from '../git.js';
import { fetchPRLabels, forgeFor, postOrUpdateComment } from '../github.js';
import { readGitHubEvent } from '../github-event.js';
import { hasLabelConflict, type LabelIntent, needsLabelChange, readLabelIntent } from '../label-intent.js';
import { runRelease } from '../release.js';
import {
  fetchStandingPRSnapshot,
  findLatestMergedStandingPR,
  type StandingPRSnapshot,
} from '../standing-pr/standing-pr.js';
import type { PreviewContext } from './context.js';
import { resolvePreviewContext } from './context.js';
import { detectPrerelease } from './detect.js';
import { formatPreviewComment } from './format.js';
import { type MergedRow, mergeForPreview } from './merge.js';

export interface PreviewOptions {
  config?: string;
  projectDir: string;
  pr?: string;
  repo?: string;
  dryRun: boolean;
  prerelease?: string | boolean;
  stable?: boolean;
  bump?: string;
  target?: string;
}

interface PullRequestEvent {
  pull_request?: { number?: number; head?: { ref?: string; sha?: string }; base?: { ref?: string; sha?: string } };
}

export async function runPreview(options: PreviewOptions): Promise<void> {
  const ciConfig = loadCIConfig({ cwd: options.projectDir, configPath: options.config });
  if (ciConfig?.prPreview?.enabled === false) {
    info('PR preview is disabled in config (ci.prPreview.enabled: false)');
    return;
  }

  const strategy = ciConfig?.releaseStrategy ?? 'direct';
  const event = readGitHubEvent<PullRequestEvent>();

  // The standing PR's head already carries the release-prep bump, so re-analysing it would double-count the version.
  if (
    strategy === 'standing-pr' &&
    event?.pull_request?.head?.ref === (ciConfig?.standingPr?.branch ?? 'release/next')
  ) {
    info('Skipping preview: this PR is the standing release PR (its manifest comment is authoritative).');
    return;
  }

  let context: PreviewContext | undefined;
  let forge: Forge | undefined;
  if (!options.dryRun) {
    try {
      context = resolvePreviewContext({ pr: options.pr, repo: options.repo });
      forge = forgeFor(context);
    } catch (error) {
      warn(`Cannot post PR comment: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const labelIntent = await readPRLabelIntent(options, ciConfig, context, forge);
  logLabelIntent(labelIntent);
  const effectiveOptions = applyLabelOverrides(options, labelIntent);

  // With `release:immediate` the preview reflects a direct release, not the queued standing PR.
  let standingPrSnapshot: StandingPRSnapshot | undefined;
  let supersedeWarning: string[] | undefined;
  if (strategy === 'standing-pr' && labelIntent.mode !== 'immediate' && context && forge) {
    try {
      standingPrSnapshot = (await fetchStandingPRSnapshot(forge, ciConfig)) ?? undefined;
    } catch {
      // Non-fatal: preview still renders without the snapshot
    }

    try {
      const branch = ciConfig?.standingPr?.branch ?? 'release/next';
      const latestMerged = await findLatestMergedStandingPR(forge, branch);
      if (latestMerged !== null) {
        const unresolved = await detectUnresolvedFailure(forge, latestMerged);
        if (unresolved) {
          supersedeWarning = renderSupersedeWarning({
            previousLabel: unresolved.previousLabel,
            published: unresolved.published,
            total: unresolved.total,
            refused: unresolved.refused,
            retryable: unresolved.retryable,
            standingPrNumber: unresolved.prNumber,
            retryLabelAvailable: true,
          });
        }
      }
    } catch {
      // Non-fatal: preview still renders without the warning
    }
  }

  let result = null;
  let refs: ChangelogRefsMode | undefined;
  const skipped = labelIntent.mode === 'commit' && labelIntent.skip;
  if (!skipped && !needsLabelChange(labelIntent)) {
    const releaseConfig = loadConfig({ cwd: effectiveOptions.projectDir, configPath: effectiveOptions.config });
    // Advisory mode scopes the analysis to this PR's commits.
    const prBaseSha =
      labelIntent.mode === 'advisory'
        ? await resolvePRBase(
            event,
            context?.prNumber,
            effectiveOptions.projectDir,
            releaseConfig.git?.remote ?? 'origin',
          )
        : undefined;
    refs = configuredRefsMode(releaseConfig.notes);
    const prereleaseFlag = resolvePrerelease(
      effectiveOptions,
      releaseConfig.version?.packages ?? [],
      effectiveOptions.projectDir,
    );

    info('Analyzing release...');
    result = await runRelease({
      config: effectiveOptions.config,
      dryRun: true,
      sync: false,
      bump: effectiveOptions.bump,
      prerelease: prereleaseFlag,
      stable: effectiveOptions.stable,
      skipNotes: true,
      skipPublish: true,
      skipGit: true,
      skipGithubRelease: true,
      skipVerification: true,
      json: false,
      verbose: false,
      quiet: true,
      projectDir: effectiveOptions.projectDir,
      target: effectiveOptions.target,
      baseRef: prBaseSha,
      skipGate: true,
    });
  } else {
    info('No release label detected — skipping version analysis');
  }

  let mergedRows: MergedRow[] | undefined;
  if (standingPrSnapshot && result) {
    // Only packages the standing PR tracks; ones it skips would otherwise show as misleading new-from-pr rows.
    const standingScope = new Set([
      ...standingPrSnapshot.manifest.versionOutput.updates.map((u) => u.packageName),
      ...standingPrSnapshot.manifest.versionOutput.changelogs.map((cl) => cl.packageName),
    ]);
    const currentForMerge = result.versionOutput.changelogs.filter((cl) => standingScope.has(cl.packageName));
    mergedRows = mergeForPreview(standingPrSnapshot.manifest.versionOutput.changelogs, currentForMerge);
  }

  const commentBody = formatPreviewComment(result, {
    strategy,
    standingPrNumber: standingPrSnapshot?.number,
    standingPrSnapshot,
    mergedRows,
    labelIntent,
    supersedeWarning,
    refs,
  });

  if (!context || !forge) {
    // biome-ignore lint/suspicious/noConsole: no PR to post to (dry run or no GitHub context), so print it
    console.log(commentBody);
    return;
  }

  info(`Posting preview comment on PR #${context.prNumber}...`);
  await postOrUpdateComment(forge, context.prNumber, commentBody);
  success(`Preview comment posted on PR #${context.prNumber}`);
}

/** `pull_request.base.sha` can lag the base branch, so commits merged there after it would count as this PR's. */
async function resolvePRBase(
  event: PullRequestEvent | undefined,
  prNumber: number | undefined,
  projectDir: string,
  remote: string,
): Promise<string | undefined> {
  const pr = event?.pull_request;
  // With `--pr`, the run's event may be another PR's, or not a PR event at all.
  if (!pr || (pr.number !== undefined && prNumber !== undefined && pr.number !== prNumber)) {
    warn(
      `This run has no pull_request event for ${prNumber ? `PR #${prNumber}` : 'the PR'}, so the preview counts every unreleased commit on the base branch, not just the PR's own.`,
    );
    return undefined;
  }
  if (pr.head?.sha) {
    const parents = await getHeadParents(projectDir);
    // GitHub's merge ref: the base branch tip merged with the PR head.
    if (parents.length === 2 && parents[1] === pr.head.sha) {
      return parents[0];
    }
  }
  // actions/checkout always names its remote `origin`, whatever `git.remote` pushes to.
  const remotes = [...new Set([remote, 'origin'])];
  if (pr.base?.ref) {
    for (const name of remotes) {
      const base = await createGitCli().mergeBase('HEAD', `refs/remotes/${name}/${pr.base.ref}`, projectDir);
      if (base) {
        return newerBase(base, pr.base.sha, projectDir);
      }
    }
  }
  if (!pr.base?.sha) {
    return undefined;
  }
  const baseRef = pr.base.ref;
  const mergeRef = pr.head?.sha ? "HEAD isn't its merge ref" : 'the event names no head commit';
  const mergeBase = baseRef
    ? `HEAD has no merge base with ${remotes.map((name) => `${name}/${baseRef}`).join(' or ')} (not fetched, or the history is too shallow)`
    : 'the event names no base branch';
  // On a PR-head checkout base.sha can be newer than where the PR branched. The engine fails on a base outside HEAD's
  // history, so without a merge base the preview isn't scoped at all.
  const eventBase = await createGitCli().mergeBase('HEAD', pr.base.sha, projectDir);
  warn(
    `Could not find this PR's base commit: ${mergeRef}, and ${mergeBase}. ` +
      (eventBase
        ? "The preview scopes from where HEAD meets pull_request.base.sha, which can lag the base branch and count commits merged there as this PR's."
        : "HEAD doesn't meet pull_request.base.sha either, so the preview counts every unreleased commit on the base branch, not just the PR's own."),
  );
  return eventBase ?? undefined;
}

/** A fork's or out-of-date `origin/<base>` gives a merge base older than `base.sha`. */
async function newerBase(mergeBase: string, eventBase: string | undefined, projectDir: string): Promise<string> {
  if (!eventBase || eventBase === mergeBase) {
    return mergeBase;
  }
  const git = createGitCli();
  const eventBaseIsNewer =
    (await git.isAncestor(mergeBase, eventBase, projectDir)) && (await git.isAncestor(eventBase, 'HEAD', projectDir));
  return eventBaseIsNewer ? eventBase : mergeBase;
}

function resolvePrerelease(
  options: PreviewOptions,
  packagePaths: string[],
  projectDir: string,
): string | boolean | undefined {
  if (options.stable) {
    return undefined;
  }

  if (options.prerelease !== undefined) {
    return options.prerelease;
  }

  const detected = detectPrerelease(packagePaths, projectDir);
  if (detected.isPrerelease) {
    info(`Detected prerelease version (identifier: ${detected.identifier})`);
    return detected.identifier;
  }

  return undefined;
}

async function readPRLabelIntent(
  options: PreviewOptions,
  ciConfig: CIConfig | undefined,
  context: PreviewContext | undefined,
  forge: Forge | undefined,
): Promise<LabelIntent> {
  // With no labels to read, the trigger alone decides, and an explicit --bump stands in for a bump label.
  const mode = ciConfig?.releaseTrigger ?? 'label';
  const unread = { ...readLabelIntent([], ciConfig), mode, reason: undefined };
  if (!context || !forge) {
    return { ...unread, releases: mode === 'commit' || Boolean(options.bump) };
  }
  try {
    return readLabelIntent(await fetchPRLabels(forge, context.prNumber), ciConfig);
  } catch {
    warn('Could not fetch PR labels — skipping label-driven overrides');
    return { ...unread, releases: mode === 'commit' };
  }
}

function logLabelIntent(intent: LabelIntent): void {
  const { mode, names, conflicts, scopes, bumps, bump, graduate, prerelease, skip } = intent;
  for (const { label, target } of scopes) {
    info(
      mode === 'advisory'
        ? `PR label "${label}" seen — advisory in standing-pr mode, no scope filter applied`
        : `PR label "${label}" detected — limiting release to packages matching "${target}"`,
    );
  }
  if (mode === 'advisory') {
    return;
  }
  if (conflicts.bump) {
    warn(`Conflicting bump labels detected (${bumps.map((b) => names[b]).join(', ')}) — release blocked`);
  }
  if (conflicts.channel) {
    warn(`Conflicting labels "${names.graduate}" and "${names.prerelease}" detected — release blocked`);
  }
  if (skip && mode === 'label') {
    warn(
      `PR label "${names.skip}" has no effect in label trigger mode — skipping is controlled by not adding bump labels`,
    );
  } else if (skip && mode === 'commit') {
    info(`PR label "${names.skip}" detected — release will be skipped`);
  }
  if (hasLabelConflict(intent)) {
    return;
  }
  if (bump) {
    info(`PR labels ask for a ${bump} release`);
  } else if (graduate) {
    info(`PR label "${names.graduate}" detected — using stable release preview`);
  } else if (prerelease) {
    info(`PR label "${names.prerelease}" detected — using prerelease preview`);
  }
}

/** Advisory labels show in the banner only: the analysis stays commit-driven, as the standing PR's would be. */
function applyLabelOverrides(options: PreviewOptions, intent: LabelIntent): PreviewOptions {
  if (intent.mode === 'advisory') {
    return options;
  }
  // The gate picks one scope but the preview shows all.
  const target = intent.scopes.map((scope) => scope.target).join(', ') || options.target;
  if (needsLabelChange(intent)) {
    return { ...options, target };
  }
  const result = { ...options, target, bump: intent.bump ?? options.bump };
  // In commit mode an explicit channel flag beats the labels.
  if (intent.mode === 'commit' && (options.stable || options.prerelease !== undefined)) {
    return result;
  }
  if (intent.graduate) {
    result.stable = true;
  } else if (intent.prerelease) {
    result.prerelease = true;
  }
  return result;
}
