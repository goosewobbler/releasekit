import type { CIConfig } from '@releasekit/config';
import { DEFAULT_LABELS, type LabelConfig } from './label-utils.js';

export type Magnitude = 'major' | 'minor' | 'patch';

/**
 * How a PR's labels take effect: `label` and `commit` are the direct strategy's triggers. Under the standing-PR
 * strategy a feeder PR's labels are `advisory`, unless `release:immediate` releases it on its own, and the
 * `standing-pr` itself is steered by its labels whatever the trigger.
 */
export type LabelMode = 'label' | 'commit' | 'immediate' | 'advisory' | 'standing-pr';

export interface LabelIntent {
  mode: LabelMode;
  /** The configured label names. */
  names: LabelConfig;
  /** Every `bump:*` label present, largest first. */
  bumps: Magnitude[];
  graduate: boolean;
  prerelease: boolean;
  skip: boolean;
  /** In config order. */
  scopes: Array<{ label: string; target: string }>;
  conflicts: { bump: boolean; channel: boolean };
  /** The bump the labels ask for. Undefined leaves it to the commits. */
  magnitude?: Magnitude;
  /**
   * `magnitude` on the requested channel. A `pre*` bump starts a fresh line (`bump:major` on `1.1.1-next.1` gives
   * `2.0.0-next.0`), where `major` with a separate prerelease flag would only increment the current one.
   */
  bump?: Magnitude | `pre${Magnitude}`;
  releases: boolean;
  /** Why the labels do or don't release. */
  reason?: string;
}

export function readLabelIntent(
  prLabels: string[],
  ciConfig: Partial<CIConfig> | undefined,
  { standingPr = false }: { standingPr?: boolean } = {},
): LabelIntent {
  const names = ciConfig?.labels ?? DEFAULT_LABELS;
  const trigger = ciConfig?.releaseTrigger ?? 'label';
  const has = (label: string): boolean => prLabels.includes(label);

  let mode: LabelMode = trigger;
  if (standingPr) {
    mode = 'standing-pr';
  } else if (ciConfig?.releaseStrategy === 'standing-pr') {
    mode = has(names.immediate) ? 'immediate' : 'advisory';
  }

  const bumps = (['major', 'minor', 'patch'] as const).filter((magnitude) => has(names[magnitude]));
  const graduate = has(names.graduate);
  const prerelease = has(names.prerelease);
  const conflicts = {
    // Commit mode reads only bump:major, so its bump labels can't conflict.
    bump: mode !== 'commit' && bumps.length > 1,
    channel: graduate && prerelease,
  };
  // Graduation takes the prerelease's own base version, so it has no bump.
  const magnitude =
    graduate || conflicts.bump ? undefined : bumps.find((bump) => mode !== 'commit' || bump === 'major');

  const intent = {
    mode,
    names,
    bumps,
    graduate,
    prerelease,
    skip: has(names.skip),
    scopes: Object.entries(ciConfig?.scopeLabels ?? {})
      .filter(([label, target]) => target && has(label))
      .map(([label, target]) => ({ label, target })),
    conflicts,
    magnitude,
    bump: magnitude && prerelease ? (`pre${magnitude}` as const) : magnitude,
  };
  return { ...intent, ...decide(intent, trigger) };
}

function decide(
  { mode, names, bumps, bump, graduate, prerelease, skip, conflicts }: Omit<LabelIntent, 'releases' | 'reason'>,
  trigger: 'label' | 'commit',
): Pick<LabelIntent, 'releases' | 'reason'> {
  if (mode === 'advisory') {
    return {
      releases: false,
      reason: `standing-pr strategy: no ${names.immediate} label — changes accumulate in the standing release PR`,
    };
  }
  if (conflicts.bump) {
    return { releases: false, reason: `conflicting bump labels: ${bumps.map((b) => names[b]).join(', ')}` };
  }
  if (conflicts.channel) {
    return { releases: false, reason: `conflicting release labels: ${names.graduate} + ${names.prerelease}` };
  }
  if (mode === 'standing-pr') {
    return { releases: true };
  }
  if (trigger === 'commit' && skip) {
    return { releases: false, reason: `${names.skip} label found` };
  }
  if (mode === 'immediate') {
    return { releases: true, reason: `${names.immediate} label found` };
  }
  if (mode === 'commit') {
    return { releases: true, reason: 'No skip label in commit mode - proceeding with release' };
  }
  if (graduate) {
    return { releases: true, reason: `${names.graduate} label found` };
  }
  if (bump) {
    return { releases: true, reason: `bump label found: ${bump}` };
  }
  return {
    releases: false,
    reason: prerelease
      ? `${names.prerelease} requires a bump:* label`
      : `No release labels found (need bump:* or ${names.graduate})`,
  };
}

export function hasLabelConflict({ mode, conflicts }: LabelIntent): boolean {
  return mode !== 'advisory' && (conflicts.bump || conflicts.channel);
}

/** Whether the PR can't release until its labels change. */
export function needsLabelChange(intent: LabelIntent): boolean {
  return hasLabelConflict(intent) || (intent.mode === 'label' && !intent.releases);
}
