import { shouldMatchPackageTargets, type VersionOutput } from '@releasekit/core';
import { lockstepGroupOf } from './graduation.js';
import {
  type ChannelSelection,
  cascadeDeselection,
  computeHierarchy,
  type PrimaryConfig,
  resolveChannelConflicts,
} from './selection-region.js';

type Update = VersionOutput['updates'][number];

interface LabelGraduation {
  stable?: boolean;
  graduate?: readonly string[];
}

export type DeniedChange = 'selection' | 'channel';

export interface SelectionInput {
  sync: boolean;
  /** The dry run's strategy. */
  strategy: VersionOutput['strategy'];
  /** Whether the dry run queued any change, offered or not. */
  queued: boolean;
  /** The queued changes the selection rows offer. */
  updates: readonly Update[];
  /** The unchanged prereleases offered a graduation row. */
  graduationNames: readonly string[];
  syncGraduationOffered: boolean;
  groups: Record<string, { sync?: string; packages?: string[] }>;
  primaryConfig?: PrimaryConfig;
  channelToggle: boolean;
  /** The ticks read from the live body, absent when it couldn't be read. */
  body?: {
    deselected: readonly string[];
    /** The rows with a toggle. */
    rows: readonly string[];
    channel: ChannelSelection;
    syncGraduation: boolean;
  };
  /** False when an authorization policy resets the body's ticks to the manifest's. */
  bodyAuthorized: boolean;
  /** What the manifest recorded. */
  prior: {
    deselected?: readonly string[];
    prereleased?: readonly string[];
    graduated?: readonly string[];
    graduationRows?: readonly string[];
    labels: LabelGraduation & { conflicts: readonly string[] };
  };
  /** The graduations the release labels ask for. */
  labels: LabelGraduation;
}

export interface SelectionDecision {
  deselected: Set<string>;
  /** The channel toggles to render ticked. */
  prereleasedTicks: string[];
  graduatedTicks: string[];
  graduationRowsTicked: Set<string>;
  syncGraduated: boolean;
  /** For the version write. */
  graduate: string[];
  prereleaseScope: string[];
  /** Every queued change is held back, and nothing else graduates. */
  allHeldBack: boolean;
  /** Body changes reset because their editor isn't authorized. */
  denied: DeniedChange[];
  warnings: string[];
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

export function decideSelection(input: SelectionInput): SelectionDecision {
  const { sync, queued, updates, graduationNames, groups, primaryConfig, channelToggle, body, prior, labels } = input;
  const denied: DeniedChange[] = [];
  const warnings: string[] = [];
  const changedNames = new Set(updates.map((u) => u.packageName));
  const graduationGroups = new Map(graduationNames.map((name) => [name, lockstepGroupOf(name, groups)]));

  const bodyDeselected = new Set(body?.deselected ?? []);
  let priorDeselected: ReadonlySet<string> = bodyDeselected;
  if (!input.bodyAuthorized) {
    const manifestDeselected = new Set(prior.deselected ?? []);
    priorDeselected = manifestDeselected;
    // The manifest holds a held-back primary's whole unit, but only rows with a toggle can differ.
    const bodyRows = new Set(body?.rows ?? []);
    const manifestShown = new Set([...manifestDeselected].filter((name) => bodyRows.has(name)));
    if (body && !setsEqual(bodyDeselected, manifestShown)) {
      denied.push('selection');
    }
  }

  const deselected = new Set<string>();
  // A residual selection region (e.g. from before the repo switched to sync) must not narrow a sync release.
  if (input.strategy !== 'sync') {
    if (primaryConfig && primaryConfig.selection !== 'granular') {
      // A held-back primary cascades to its whole closure (reference-counted: a shared child releases while any
      // owner does), so groups are never split and the lockstep guard below doesn't apply.
      for (const name of cascadeDeselection(computeHierarchy([...updates], primaryConfig), priorDeselected)) {
        deselected.add(name);
      }
    } else {
      // A lockstep (fixed/linked) member's untick is ignored, so its row re-renders ticked.
      for (const name of priorDeselected) {
        if (!changedNames.has(name)) {
          continue;
        }
        const update = updates.find((u) => u.packageName === name);
        const groupSync = update?.group ? groups[update.group]?.sync : undefined;
        if (groupSync === 'fixed' || groupSync === 'linked') {
          warnings.push(
            `Selection: ignoring held-back \`${name}\` — lockstep group \`${update?.group}\` members release together.`,
          );
          continue;
        }
        deselected.add(name);
      }
    }
  }

  // A channel shift must move the package's whole group; independent groups put each member on its own prerelease
  // line, fixed/linked share one.
  const expandToGroup = (names: Iterable<string>): string[] => {
    const out = new Set<string>();
    for (const name of names) {
      out.add(name);
      const grp = updates.find((u) => u.packageName === name)?.group;
      if (grp) {
        for (const u of updates) {
          if (u.group === grp) {
            out.add(u.packageName);
          }
        }
      }
    }
    return [...out];
  };

  // Fixed/linked members share one version, so a graduation row's tick moves its whole group.
  const expandGraduationRows = (names: Iterable<string>): string[] => {
    const out = new Set<string>();
    for (const name of names) {
      out.add(name);
      const group = graduationGroups.get(name);
      if (group === undefined) {
        continue;
      }
      for (const [mate, mateGroup] of graduationGroups) {
        if (mateGroup === group) {
          out.add(mate);
        }
      }
    }
    return [...out];
  };

  // A label renders its graduation ticked, so once the label goes, that rendered tick mustn't count as the user's.
  const priorLabelsApplied = prior.labels.conflicts.length === 0;
  const priorLabelGraduated = (name: string): boolean =>
    priorLabelsApplied &&
    (!!prior.labels.stable || shouldMatchPackageTargets(name, [...(prior.labels.graduate ?? [])]));
  const priorForced = new Set([
    ...expandGraduationRows(graduationNames.filter(priorLabelGraduated)),
    ...expandToGroup([...changedNames].filter(priorLabelGraduated)),
  ]);
  const priorSyncForced = priorLabelsApplied && !!prior.labels.stable;
  // The sync checkbox looks the same with or without queued changes, so a tick given with none lapses once some arrive.
  const priorSyncLapsed = sync && queued && (prior.graduationRows?.length ?? 0) > 0;
  const userTicks = (names: Iterable<string>, among: Iterable<string>): string[] => {
    const allowed = new Set(among);
    return [...names].filter((name) => allowed.has(name) && !priorForced.has(name));
  };

  // Nested toggles count only with channelToggle; graduation rows and the sync checkbox always show.
  const bodyChannel = body?.channel ?? { prereleased: [], graduated: [], graduationRows: [] };
  let prereleasedTicks = channelToggle ? [...bodyChannel.prereleased] : [];
  let graduatedTicks = channelToggle ? userTicks(bodyChannel.graduated, changedNames) : [];
  let graduationRowTicks = userTicks([...bodyChannel.graduated, ...bodyChannel.graduationRows], graduationNames);
  // Ticking any member's row graduates its group, so unticking any member's row ungraduates it.
  const bodyRowTicks = new Set(graduationRowTicks);
  const untickedRows = (prior.graduationRows ?? []).filter(
    (name) => graduationNames.includes(name) && !bodyRowTicks.has(name),
  );
  const ungraduated = new Set(expandGraduationRows(untickedRows));
  graduationRowTicks = graduationRowTicks.filter((name) => !ungraduated.has(name));
  let syncGraduationTick = !!body?.syncGraduation && !priorSyncForced && !priorSyncLapsed;

  // As with the selection, channels reset to the manifest's unless an authorized actor last wrote the body.
  // The manifest stores group-expanded sets but the body holds raw ticks, so expand the body before comparing or
  // untoggled group-mates misfire the notice.
  if (!input.bodyAuthorized) {
    const manifestPrereleased = channelToggle ? [...(prior.prereleased ?? [])] : [];
    const manifestGraduated = prior.graduated ?? [];
    const manifestRowTicks = new Set(prior.graduationRows ?? []);
    const manifestNested = channelToggle
      ? userTicks(
          manifestGraduated.filter((name) => !manifestRowTicks.has(name)),
          changedNames,
        )
      : [];
    const manifestRows = userTicks(manifestGraduated, graduationNames);
    const manifestSync = sync && manifestGraduated.length > 0 && !priorSyncForced && !priorSyncLapsed;
    const bodyPrereleased = new Set(expandToGroup(prereleasedTicks));
    const bodyGraduated = new Set(expandToGroup(graduatedTicks));
    // Only an added graduate toggle triggers the notice.
    const prereleaseChanged = !setsEqual(bodyPrereleased, new Set(manifestPrereleased));
    const graduateAdded = [...bodyGraduated].some((name) => !manifestNested.includes(name));
    const rowsChanged = !setsEqual(new Set(expandGraduationRows(graduationRowTicks)), new Set(manifestRows));
    const syncChanged = input.syncGraduationOffered && syncGraduationTick !== manifestSync;
    prereleasedTicks = manifestPrereleased;
    graduatedTicks = manifestNested;
    graduationRowTicks = manifestRows;
    syncGraduationTick = manifestSync;
    if (body && (prereleaseChanged || graduateAdded || rowsChanged || syncChanged)) {
      denied.push('channel');
    }
  }

  const prereleaseScope = expandToGroup(prereleasedTicks.filter((n) => !deselected.has(n)));
  const labelGraduatedRows = graduationNames.filter(
    (name) => !!labels.stable || shouldMatchPackageTargets(name, [...(labels.graduate ?? [])]),
  );
  const graduationRowsTicked = new Set(expandGraduationRows([...graduationRowTicks, ...labelGraduatedRows]));
  const syncGraduated = !!labels.stable || (input.syncGraduationOffered && syncGraduationTick);
  const graduateTargets = [
    ...new Set([
      ...(labels.graduate ?? []),
      ...expandToGroup(graduatedTicks.filter((n) => !deselected.has(n))),
      ...graduationRowsTicked,
    ]),
  ];
  // Targets can be globs (`graduate:@scope/*`); expand them so the conflict check drops only the packages a
  // prerelease toggle also names, not the whole glob.
  const graduateAll = [...changedNames, ...graduationNames].filter((name) =>
    shouldMatchPackageTargets(name, graduateTargets),
  );
  const { graduate, conflicts } = resolveChannelConflicts(graduateAll, prereleaseScope);
  if (conflicts.length > 0) {
    warnings.push(
      `Selection: ${conflicts.map((name) => `\`${name}\``).join(', ')} set to prerelease and graduate at ` +
        'once — the prerelease toggle wins; remove the graduate label to graduate to stable instead.',
    );
  }

  const allHeldBack =
    updates.length > 0 &&
    updates.every((u) => deselected.has(u.packageName)) &&
    graduate.every((name) => deselected.has(name));

  return {
    deselected,
    prereleasedTicks,
    graduatedTicks,
    graduationRowsTicked,
    syncGraduated,
    graduate,
    prereleaseScope,
    allHeldBack,
    denied,
    warnings,
  };
}
