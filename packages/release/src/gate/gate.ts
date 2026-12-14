import type { CIConfig, ReleaseKitConfig } from '@releasekit/config';
import { loadConfig as loadReleaseKitConfig } from '@releasekit/config';
import { info, warn } from '@releasekit/core';
import type { Forge } from '@releasekit/forge';
import { getGitHubContext, getHeadCommitMessage, getUpstreamSha, matchesSkipPattern, tagAfter } from '../git.js';
import { fetchPRLabels, findMergedPRsForCommit, forgeFor, PRLookupError, postOrUpdateComment } from '../github.js';
import { readGitHubEvent } from '../github-event.js';
import { DEFAULT_LABELS, type LabelConfig, resolveScopeToTarget } from '../label-utils.js';
import { evaluatePR, type PREvaluation } from './evaluate-pr.js';

const NOTIFY_MARKER = '<!-- releasekit-gate-notify -->';

export interface GateOutput {
  shouldRelease: boolean;
  bump?: string;
  scope?: string;
  target?: string;
  stable?: boolean;
  prerelease?: boolean;
  labels: string[];
  prNumbers: number[];
  blocked?: boolean;
  reason?: string;
  evaluations: PREvaluation[];
}

export interface GateOptions {
  config?: string;
  projectDir: string;
  scope?: string;
  json?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  /** Comment on PRs whose release intent didn't produce a release; disable for dry runs and local scripts. */
  notify?: boolean;
}

export async function runGate(options: GateOptions): Promise<GateOutput> {
  const releaseKitConfig = await loadReleaseKitConfig({ cwd: options.projectDir, configPath: options.config });
  const ciConfig = releaseKitConfig.ci;

  // `sha` stands in for "are we in GitHub Actions?".
  const githubContext = getGitHubContext();
  if (!githubContext?.sha) {
    return {
      shouldRelease: false,
      labels: [],
      prNumbers: [],
      evaluations: [],
      reason: 'No GitHub context available (missing GITHUB_REPOSITORY or GITHUB_SHA)',
    };
  }

  const token = githubContext.token;
  if (!token) {
    return {
      shouldRelease: false,
      labels: [],
      prNumbers: [],
      evaluations: [],
      reason: 'No GITHUB_TOKEN available',
    };
  }

  const forge = forgeFor({ token, owner: githubContext.owner, repo: githubContext.repo });
  let result: GateOutput;
  try {
    result = await decideFromMergedPRs({
      forge,
      releaseKitConfig,
      projectDir: options.projectDir,
      pushedSha: githubContext.sha,
      scope: options.scope,
    });
  } catch (err) {
    if (!(err instanceof PRLookupError)) {
      throw err;
    }
    warn(err.message);
    return { shouldRelease: false, labels: [], prNumbers: [], evaluations: [], reason: err.message };
  }

  if (options.notify !== false) {
    await notifyInsufficientLabels(
      forge,
      result.evaluations,
      ciConfig?.releaseTrigger ?? 'label',
      ciConfig?.labels ?? DEFAULT_LABELS,
    );
  }

  return result;
}

export interface MergedPRDecisionInput {
  forge: Forge;
  releaseKitConfig: ReleaseKitConfig;
  projectDir: string;
  /** `GITHUB_SHA`, whose merged PR decides; in a `workflow_run`, the commit the triggering run tested decides. */
  pushedSha: string;
  scope?: string;
}

/**
 * The gate's verdict on the pushed commit's merged PR, shared by `gate` and `release`. `prNumbers` is empty for a
 * direct push; a failed lookup throws a {@link PRLookupError}.
 */
export async function decideFromMergedPRs(input: MergedPRDecisionInput): Promise<GateOutput> {
  const testedSha = workflowRunHeadSha();
  if (!testedSha) {
    return decideForCommit(input);
  }
  const verdict = await decideForCommit({ ...input, pushedSha: testedSha });
  if (!verdict.shouldRelease) {
    return verdict;
  }
  const untested = await untestedTip(input, testedSha);
  if (!untested) {
    return verdict;
  }
  const winner = verdict.evaluations.find((e) => e.shouldRelease);
  const subject = winner ? `PR #${winner.prNumber}` : 'the pushed commit';
  const reason = `Not releasing ${subject}: the triggering workflow run tested ${testedSha.slice(0, 7)}, not ${untested}`;
  warn(reason);
  const { labels, prNumbers, evaluations } = verdict;
  return { shouldRelease: false, labels, prNumbers, evaluations, reason };
}

/** The tip past the tested commit, phrased for the skip reason; undefined if there is none. */
async function untestedTip(input: MergedPRDecisionInput, testedSha: string): Promise<string | undefined> {
  if (input.pushedSha !== testedSha) {
    return `${input.pushedSha.slice(0, 7)}, the default branch's tip`;
  }
  // `skip-checkout` syncs the checkout to the branch tip after the event fired, so the tip can be past GITHUB_SHA.
  // Compare origin's tip, not HEAD: the job's own commits are rebased on top of it.
  const upstream = await getUpstreamSha(input.projectDir);
  if (upstream && upstream !== testedSha) {
    return `${upstream.slice(0, 7)}, the checked-out branch's tip`;
  }
  return undefined;
}

function workflowRunHeadSha(): string | undefined {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_run') {
    return undefined;
  }
  return readGitHubEvent<{ workflow_run?: { head_sha?: string } }>()?.workflow_run?.head_sha;
}

async function decideForCommit(input: MergedPRDecisionInput): Promise<GateOutput> {
  const { forge, releaseKitConfig, projectDir, pushedSha, scope } = input;
  const ciConfig = releaseKitConfig.ci;

  // A re-run keeps its GITHUB_SHA, but `skip-checkout` syncs past that commit's release, so its labels would bump again.
  // Only a sync tag covers every package; the version step checks each package's own tag.
  const releasedIn = (releaseKitConfig.version?.sync ?? true) ? await tagAfter(pushedSha, projectDir) : null;
  if (releasedIn) {
    const reason = `The pushed commit was already released in ${releasedIn}`;
    info(reason);
    return { shouldRelease: false, labels: [], prNumbers: [], evaluations: [], reason };
  }

  let prNumbers: number[];
  try {
    prNumbers = await findMergedPRsForCommit(forge, pushedSha);
  } catch (err) {
    throw new PRLookupError(
      `Could not look up the PR for ${pushedSha}: ${err instanceof Error ? err.message : String(err)}. ` +
        'Grant the workflow token `pull-requests: read`.',
    );
  }
  // Commit mode releases every push, so a direct push releases from commits; elsewhere it has no labels to release by.
  const directPushReleases =
    prNumbers.length === 0 &&
    (ciConfig?.releaseTrigger ?? 'label') === 'commit' &&
    (ciConfig?.releaseStrategy ?? 'direct') === 'direct';
  if (prNumbers.length === 0 && !directPushReleases) {
    info('The pushed commit is not from a merged PR');
    return {
      shouldRelease: false,
      labels: [],
      prNumbers: [],
      evaluations: [],
      reason: 'The pushed commit is not from a merged PR',
    };
  }

  const labelConfig = ciConfig?.labels ?? DEFAULT_LABELS;
  const inStandingPr = (ciConfig?.releaseStrategy ?? 'direct') === 'standing-pr';

  // Labels are never unioned across PRs, so one PR's labels can't change another's verdict.
  const evaluations = await Promise.all(
    prNumbers.map(async (prNumber) => {
      const labels = await fetchPRLabels(forge, prNumber);
      const headRef =
        inStandingPr && labels.includes(labelConfig.immediate)
          ? (await forge.getPullRequest(prNumber)).headRef
          : undefined;
      return evaluatePR(prNumber, labels, labelConfig, ciConfig, headRef);
    }),
  );

  return computeGateResult({
    evaluations,
    prNumbers,
    projectDir,
    scope,
    ciConfig,
    releaseKitConfig,
    directPushReleases,
  });
}

interface ComputeGateInput {
  evaluations: PREvaluation[];
  prNumbers: number[];
  projectDir: string;
  scope?: string;
  ciConfig: CIConfig | undefined;
  releaseKitConfig: ReleaseKitConfig;
  /** A commit-mode direct push: no PR to evaluate, but it releases. */
  directPushReleases: boolean;
}

async function computeGateResult(input: ComputeGateInput): Promise<GateOutput> {
  const { evaluations, prNumbers, projectDir, scope, ciConfig, releaseKitConfig, directPushReleases } = input;

  const blocked = evaluations.find((e) => e.blocked);
  if (blocked) {
    return {
      shouldRelease: false,
      blocked: true,
      stable: false,
      labels: blocked.labels,
      prNumbers,
      evaluations,
      reason: blocked.reason,
    };
  }

  const winner = evaluations.find((e) => e.shouldRelease);

  let resolvedScope = winner?.scope;
  let resolvedTarget = winner?.target;
  if (scope) {
    if (!ciConfig?.scopeLabels || Object.keys(ciConfig.scopeLabels).length === 0) {
      throw new Error(`--scope "${scope}" provided but ci.scopeLabels is not configured`);
    }
    resolvedTarget = resolveScopeToTarget(scope, ciConfig.scopeLabels);
    resolvedScope = scope;
    info(`Scope "${scope}" resolved to target: ${resolvedTarget}`);
  } else if (winner?.scope) {
    info(`Scope from PR #${winner.prNumber} label "scope:${winner.scope}" resolved to target: ${winner.target}`);
  }

  if (!winner && !directPushReleases) {
    const primaryReason = evaluations[0]?.reason ?? 'The merged PR has no labels that call for a release';
    info(`The merged PR (${prNumbers.join(', ')}) has no labels that call for a release`);
    return {
      shouldRelease: false,
      stable: false,
      labels: evaluations[0]?.labels ?? [],
      prNumbers,
      evaluations,
      reason: primaryReason,
    };
  }

  // Stops the gate firing on its own release commits.
  const releaseConfig = releaseKitConfig.release;
  if (releaseConfig?.ci?.skipPatterns?.length) {
    const headCommit = await getHeadCommitMessage(projectDir);
    if (headCommit) {
      const matchedPattern = matchesSkipPattern(headCommit, releaseConfig.ci.skipPatterns);
      if (matchedPattern) {
        return {
          shouldRelease: false,
          bump: winner?.bump,
          scope: resolvedScope,
          target: resolvedTarget,
          stable: winner?.stable,
          labels: winner?.labels ?? [],
          prNumbers,
          evaluations,
          reason: `Commit matches skip pattern: "${matchedPattern}"`,
        };
      }
    }
  }

  if (!winner) {
    info('The pushed commit is not from a merged PR, so it releases from commits');
    return {
      shouldRelease: true,
      scope: resolvedScope,
      target: resolvedTarget,
      labels: [],
      prNumbers,
      evaluations,
      reason: 'The pushed commit is not from a merged PR',
    };
  }

  info(`Found labels on winning PR #${winner.prNumber}: ${winner.labels.join(', ')}`);

  return {
    shouldRelease: true,
    bump: winner.bump,
    scope: resolvedScope,
    target: resolvedTarget,
    stable: winner.stable,
    prerelease: winner.prerelease,
    labels: winner.labels,
    prNumbers,
    evaluations,
    reason: winner.reason,
  };
}

/** In commit mode a non-release is a deliberate `release:skip`, not a user error, so only `blocked` notifies. */
function shouldNotifyPR(e: PREvaluation, trigger: 'commit' | 'label'): boolean {
  if (e.shouldRelease) {
    return false;
  }
  if (e.blocked) {
    return true;
  }
  if (!e.hasReleaseIntent) {
    return false;
  }
  return trigger === 'label';
}

async function notifyInsufficientLabels(
  forge: Forge,
  evaluations: PREvaluation[],
  trigger: 'commit' | 'label',
  labelConfig: LabelConfig,
): Promise<void> {
  await Promise.all(
    evaluations.map(async (e) => {
      if (!shouldNotifyPR(e, trigger)) {
        return;
      }
      try {
        const body = buildNotifyBody(e, labelConfig);
        await postOrUpdateComment(forge, e.prNumber, body, NOTIFY_MARKER);
        info(`Posted gate notify comment on PR #${e.prNumber}`);
      } catch (err) {
        warn(`Failed to post gate notify comment on PR #${e.prNumber}: ${err instanceof Error ? err.message : err}`);
      }
    }),
  );
}

function buildNotifyBody(e: PREvaluation, labelConfig: LabelConfig): string {
  const reason = e.reason ?? 'labels did not meet the release trigger requirements';
  const actionLines = e.blocked
    ? [
        'Remove the conflicting labels so only one bump label remains (or only one of',
        `\`${labelConfig.graduate}\` / \`${labelConfig.prerelease}\`), then re-run the release workflow.`,
      ]
    : [
        `Add a bump label (\`${labelConfig.major}\`, \`${labelConfig.minor}\`, or \`${labelConfig.patch}\`) and re-run the release workflow.`,
        '',
        `For prereleases, combine \`${labelConfig.prerelease}\` with a bump label.`,
      ];
  return [
    NOTIFY_MARKER,
    '',
    '## ⚠️ This PR did not trigger a release',
    '',
    `**Reason:** ${reason}`,
    '',
    '### To trigger a release',
    '',
    ...actionLines,
    '',
    '*Posted automatically by [ReleaseKit](https://github.com/goosewobbler/releasekit) gate.*',
  ].join('\n');
}
