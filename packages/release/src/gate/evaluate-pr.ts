import type { CIConfig } from '@releasekit/config';
import { hasLabelConflict, readLabelIntent } from '../label-intent.js';
import type { LabelConfig } from '../label-utils.js';

export interface PREvaluation {
  prNumber: number;
  labels: string[];
  shouldRelease: boolean;
  bump?: string;
  scope?: string;
  target?: string;
  stable?: boolean;
  /** Commit mode's `channel:prerelease`: a prerelease at the bump the commits give. */
  prerelease?: boolean;
  blocked?: boolean;
  reason?: string;
  /** The merged PR is the standing release PR, which publishes from its manifest, so `release` refuses it. */
  refusedStandingPr?: boolean;
  /** Decides whether a non-releasing verdict gets a notify comment; not simply "has release labels". */
  hasReleaseIntent: boolean;
}

export function standingPRImmediateRefusal(
  prNumber: number,
  headRef: string | undefined,
  labelConfig: LabelConfig,
  ciConfig: CIConfig | undefined,
): string | undefined {
  if (headRef !== (ciConfig?.standingPr?.branch ?? 'release/next')) {
    return undefined;
  }
  return `PR #${prNumber} is the standing release PR, which publishes from its manifest; ${labelConfig.immediate} doesn't apply to it`;
}

export function evaluatePR(
  prNumber: number,
  labels: string[],
  labelConfig: LabelConfig,
  ciConfig: CIConfig | undefined,
  headRef?: string,
): PREvaluation {
  const intent = readLabelIntent(labels, { ...ciConfig, labels: labelConfig });
  // With several scope labels, the first one on the PR wins.
  const scopeLabel = labels.find((label) => intent.scopes.some((scope) => scope.label === label));
  const pr = {
    prNumber,
    labels,
    scope: scopeLabel?.replace(/^scope:/, ''),
    target: intent.scopes.find((scope) => scope.label === scopeLabel)?.target,
  };

  // Without the immediate label a feeder PR's labels are advisory, so it's neutral: no conflict check, no notify.
  if (intent.mode === 'advisory') {
    return { ...pr, shouldRelease: false, stable: false, reason: intent.reason, hasReleaseIntent: false };
  }

  const standingRefusal = standingPRImmediateRefusal(prNumber, headRef, labelConfig, ciConfig);
  if (standingRefusal) {
    return {
      ...pr,
      shouldRelease: false,
      stable: false,
      reason: standingRefusal,
      refusedStandingPr: true,
      // The notify comment asks for a bump label, which wouldn't help: the standing PR still publishes on its own.
      hasReleaseIntent: false,
    };
  }

  const hasReleaseIntent =
    intent.bumps.length > 0 ||
    intent.graduate ||
    intent.prerelease ||
    intent.scopes.length > 0 ||
    labels.includes(labelConfig.immediate);

  if (hasLabelConflict(intent)) {
    return {
      ...pr,
      shouldRelease: false,
      blocked: true,
      reason: `PR #${prNumber} has ${intent.reason}`,
      hasReleaseIntent,
    };
  }
  if (!intent.releases) {
    return { ...pr, shouldRelease: false, stable: false, reason: intent.reason, hasReleaseIntent };
  }

  // The channel alone keeps the current prerelease line going: `prerelease` increments it on the immediate path, and
  // commit mode's flag prereleases at the bump the commits give.
  const channelOnly = intent.prerelease && !intent.bump;
  return {
    ...pr,
    shouldRelease: true,
    bump: channelOnly && intent.mode === 'immediate' ? 'prerelease' : intent.bump,
    prerelease: (channelOnly && intent.mode === 'commit') || undefined,
    stable: intent.graduate,
    reason: intent.reason,
    hasReleaseIntent,
  };
}
