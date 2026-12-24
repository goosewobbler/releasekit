import type { CIConfig, ReleaseKitConfig } from '@releasekit/config';
import { loadConfig as loadReleaseKitConfig } from '@releasekit/config';
import { info, warn } from '@releasekit/core';
import type { Forge } from '@releasekit/forge';
import { getUpstreamSha, headSkipPattern, tagAfter } from '../git.js';
import { fetchPRLabels, PRLookupError, postOrUpdateComment } from '../github.js';
import { DEFAULT_LABELS, type LabelConfig, resolveScopeFlag } from '../label-utils.js';
import { type ReleaseTrigger, resolveReleaseTrigger, type TriggerResolution } from '../release-trigger.js';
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

const NO_TRIGGER_REASONS = {
  context: 'No GitHub context available (missing GITHUB_REPOSITORY or GITHUB_SHA)',
  token: 'No GITHUB_TOKEN available',
};

export async function runGate(
  options: GateOptions,
  { trigger, ...resolution }: TriggerResolution = resolveReleaseTrigger(),
): Promise<GateOutput> {
  const releaseKitConfig = await loadReleaseKitConfig({ cwd: options.projectDir, configPath: options.config });
  const ciConfig = releaseKitConfig.ci;

  if (!trigger?.pushedSha) {
    const reason = NO_TRIGGER_REASONS['missing' in resolution ? resolution.missing : 'context'];
    return { shouldRelease: false, labels: [], prNumbers: [], evaluations: [], reason };
  }

  let result: GateOutput;
  try {
    result = await decideFromMergedPRs({
      trigger,
      releaseKitConfig,
      projectDir: options.projectDir,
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
      trigger.forge,
      result.evaluations,
      ciConfig?.releaseTrigger ?? 'label',
      ciConfig?.labels ?? DEFAULT_LABELS,
    );
  }

  return result;
}

export interface MergedPRDecisionInput {
  trigger: ReleaseTrigger;
  releaseKitConfig: ReleaseKitConfig;
  projectDir: string;
  scope?: string;
}

/**
 * The gate's verdict on the merged PR of the commit being released, shared by `gate` and `release`. `prNumbers` is
 * empty for a direct push; a failed lookup throws a {@link PRLookupError}.
 */
export async function decideFromMergedPRs(input: MergedPRDecisionInput): Promise<GateOutput> {
  const { trigger } = input;
  const verdict = await decideForCommit(input);
  if (!trigger.testedSha || !verdict.shouldRelease) {
    return verdict;
  }
  const untested = await untestedTip(input, trigger.testedSha);
  if (!untested) {
    return verdict;
  }
  const winner = verdict.evaluations.find((e) => e.shouldRelease);
  const subject = winner ? `PR #${winner.prNumber}` : 'the pushed commit';
  const reason = `Not releasing ${subject}: the triggering workflow run tested ${trigger.testedSha.slice(0, 7)}, not ${untested}`;
  warn(reason);
  const { labels, prNumbers, evaluations } = verdict;
  return { shouldRelease: false, labels, prNumbers, evaluations, reason };
}

async function untestedTip(input: MergedPRDecisionInput, testedSha: string): Promise<string | undefined> {
  const { pushedSha } = input.trigger;
  if (pushedSha && pushedSha !== testedSha) {
    return `${pushedSha.slice(0, 7)}, the default branch's tip`;
  }
  // `skip-checkout` can sync the checkout past GITHUB_SHA; origin's tip, unlike HEAD, excludes the job's own commits.
  const upstream = await getUpstreamSha(input.projectDir);
  if (upstream && upstream !== testedSha) {
    return `${upstream.slice(0, 7)}, the checked-out branch's tip`;
  }
  return undefined;
}

async function decideForCommit(input: MergedPRDecisionInput): Promise<GateOutput> {
  const { trigger, releaseKitConfig, projectDir, scope } = input;
  const { forge, releaseSha } = trigger;
  const ciConfig = releaseKitConfig.ci;

  // A re-run keeps its GITHUB_SHA, but `skip-checkout` syncs past that commit's release, so its labels would bump again.
  // Only a sync tag covers every package; the version step checks each package's own tag.
  const releasedIn =
    releaseSha && (releaseKitConfig.version?.sync ?? true) ? await tagAfter(releaseSha, projectDir) : null;
  if (releasedIn) {
    const reason = `The pushed commit was already released in ${releasedIn}`;
    info(reason);
    return { shouldRelease: false, labels: [], prNumbers: [], evaluations: [], reason };
  }

  const prNumbers = await trigger.mergedPRs();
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
    resolvedTarget = resolveScopeFlag(scope, ciConfig?.scopeLabels);
    resolvedScope = scope;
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
  const matchedPattern = await headSkipPattern(projectDir, releaseKitConfig.release?.ci?.skipPatterns);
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
