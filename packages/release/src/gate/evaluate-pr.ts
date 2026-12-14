import type { CIConfig } from '@releasekit/config';
import { composeBumpFromLabels, detectLabelConflicts, type LabelConfig } from '../label-utils.js';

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
  const trigger = ciConfig?.releaseTrigger ?? 'label';
  const scopeLabels = ciConfig?.scopeLabels ?? {};

  const releaseLabelNames = new Set<string>([
    labelConfig.major,
    labelConfig.minor,
    labelConfig.patch,
    labelConfig.graduate,
    labelConfig.prerelease,
    labelConfig.immediate,
  ]);
  const hasScopeLabel = labels.some((l) => Boolean(scopeLabels[l]));
  const hasReleaseIntent = labels.some((l) => releaseLabelNames.has(l)) || hasScopeLabel;

  let scope: string | undefined;
  let target: string | undefined;
  for (const label of labels) {
    if (scopeLabels[label]) {
      scope = label.replace(/^scope:/, '');
      target = scopeLabels[label];
      break;
    }
  }

  // Without the immediate label a feeder PR's labels are advisory, so it's neutral: no conflict check, no notify.
  const inStandingPr = (ciConfig?.releaseStrategy ?? 'direct') === 'standing-pr';
  if (inStandingPr && !labels.includes(labelConfig.immediate)) {
    return {
      prNumber,
      labels,
      shouldRelease: false,
      scope,
      target,
      stable: false,
      reason: `standing-pr strategy: no ${labelConfig.immediate} label — changes accumulate in the standing release PR`,
      // Forced false even with bump/scope labels: a feeder PR's advisory labels aren't release intent.
      hasReleaseIntent: false,
    };
  }

  const standingRefusal = standingPRImmediateRefusal(prNumber, headRef, labelConfig, ciConfig);
  if (standingRefusal) {
    return {
      prNumber,
      labels,
      shouldRelease: false,
      scope,
      target,
      stable: false,
      reason: standingRefusal,
      refusedStandingPr: true,
      // The notify comment asks for a bump label, which wouldn't help: the standing PR still publishes on its own.
      hasReleaseIntent: false,
    };
  }

  const conflict = detectLabelConflicts(labels, labelConfig);

  // Bump labels set the bump in label mode and on the immediate path; elsewhere in commit mode only bump:major counts.
  if ((trigger === 'label' || inStandingPr) && conflict.bumpConflict) {
    return {
      prNumber,
      labels,
      shouldRelease: false,
      blocked: true,
      reason: `PR #${prNumber} has conflicting bump labels: ${conflict.bumpLabelsPresent.join(', ')}`,
      hasReleaseIntent,
      scope,
      target,
    };
  }

  if (conflict.prereleaseConflict) {
    return {
      prNumber,
      labels,
      shouldRelease: false,
      blocked: true,
      reason: `PR #${prNumber} has conflicting release labels: ${labelConfig.graduate} + ${labelConfig.prerelease}`,
      hasReleaseIntent,
      scope,
      target,
    };
  }

  const bump = composeBumpFromLabels(labels, labelConfig);

  if (trigger === 'commit' && labels.includes(labelConfig.skip)) {
    return {
      prNumber,
      labels,
      shouldRelease: false,
      scope,
      target,
      stable: false,
      reason: `${labelConfig.skip} label found`,
      hasReleaseIntent,
    };
  }

  // Whatever the trigger, commits decide the bump as merging the standing PR would; bump and channel labels override.
  if (inStandingPr) {
    return {
      prNumber,
      labels,
      shouldRelease: true,
      bump,
      scope,
      target,
      stable: labels.includes(labelConfig.graduate),
      reason: `${labelConfig.immediate} label found`,
      hasReleaseIntent,
    };
  }

  if (trigger === 'label') {
    const hasBumpLabel = labels.some(
      (l) => l === labelConfig.major || l === labelConfig.minor || l === labelConfig.patch,
    );
    const hasGraduateLabel = labels.includes(labelConfig.graduate);
    const hasPrereleaseLabel = labels.includes(labelConfig.prerelease);

    if (hasBumpLabel || hasGraduateLabel) {
      const isGraduation = hasGraduateLabel && !hasPrereleaseLabel;
      return {
        prNumber,
        labels,
        shouldRelease: true,
        bump,
        scope,
        target,
        stable: isGraduation,
        reason: hasGraduateLabel ? `${labelConfig.graduate} label found` : `bump label found: ${bump}`,
        hasReleaseIntent,
      };
    }

    if (hasPrereleaseLabel) {
      return {
        prNumber,
        labels,
        shouldRelease: false,
        scope,
        target,
        stable: false,
        reason: `${labelConfig.prerelease} requires a bump:* label`,
        hasReleaseIntent,
      };
    }

    return {
      prNumber,
      labels,
      shouldRelease: false,
      scope,
      target,
      stable: false,
      reason: `No release labels found (need bump:* or ${labelConfig.graduate})`,
      hasReleaseIntent,
    };
  }

  const forcesMajor = labels.includes(labelConfig.major) && !labels.includes(labelConfig.graduate);
  const majorBump = labels.includes(labelConfig.prerelease) ? 'premajor' : 'major';
  return {
    prNumber,
    labels,
    shouldRelease: true,
    // Commits set the bump, as the preview shows, and only bump:major overrides it. Major & prerelease is premajor,
    // which starts a fresh line instead of incrementing the current one.
    bump: forcesMajor ? majorBump : undefined,
    prerelease: (!forcesMajor && labels.includes(labelConfig.prerelease)) || undefined,
    scope,
    target,
    stable: labels.includes(labelConfig.graduate),
    reason: 'No skip label in commit mode - proceeding with release',
    hasReleaseIntent,
  };
}
