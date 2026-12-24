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
  strategy: VersionOutput['strategy'];
  /** Whether the dry run queued anything, even below `minPackages`. */
  queued: boolean;
  /** The queued changes, one selection row each. */
  updates: readonly Update[];
  /** The unchanged prereleases, one graduation row each. */
  graduationNames: readonly string[];
  /** The queued prereleases that can graduate, whose rows show the toggle. */
  graduatable: ReadonlySet<string>;
  syncGraduationOffered: boolean;
  groups: Record<string, { sync?: string; packages?: string[] }>;
  primaryConfig?: PrimaryConfig;
  channelToggle: boolean;
  /** The live body's ticks, absent when it couldn't be read. */
  body?: {
    deselected: readonly string[];
    /** The packages whose row has a toggle. */
    rows: readonly string[];
    channel: ChannelSelection;
    syncGraduation: boolean;
  };
  /** False when an authorization policy resets the body's ticks to the manifest's. */
  bodyAuthorized: boolean;
  /** The previous update's manifest. */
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
  /** Every queued change is held back, and nothing else graduates. */
  allHeldBack: boolean;
  /** The checkboxes to render ticked. */
  ticks: {
    prereleased: string[];
    graduated: string[];
    graduationRows: Set<string>;
    syncGraduation: boolean;
  };
  /** The version write's channel options. */
  write: {
    graduate: string[];
    prereleaseScope: string[];
  };
  /** Body changes reset because their editor isn't authorized. */
  denied: DeniedChange[];
  warnings: string[];
}

interface ChannelTicks {
  prereleased: string[];
  graduated: string[];
  graduationRows: string[];
  syncGraduation: boolean;
}

interface PackageIndex {
  changed: ReadonlySet<string>;
  update(name: string): Update | undefined;
  /**
   * A channel shift must move the package's whole group; independent groups put each member on its own prerelease
   * line, fixed/linked share one.
   */
  toGroup(names: Iterable<string>): string[];
  toLockstepGroup(names: Iterable<string>): string[];
  /** Fixed/linked members share one version, so a graduation row's tick moves its whole group. */
  toGraduationGroup(names: Iterable<string>): string[];
}

export function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

function isLockstep(update: Update, groups: SelectionInput['groups']): boolean {
  const sync = update.group ? groups[update.group]?.sync : undefined;
  return sync === 'fixed' || sync === 'linked';
}

function packageIndex({ updates, graduationNames, groups }: SelectionInput): PackageIndex {
  const byName = new Map(updates.map((u) => [u.packageName, u]));
  const groupExpander = (byGroup: ReadonlyMap<string, string | undefined>) => {
    const members = new Map<string, string[]>();
    for (const [name, group] of byGroup) {
      if (group !== undefined) {
        members.set(group, [...(members.get(group) ?? []), name]);
      }
    }
    return (names: Iterable<string>): string[] => {
      const out = new Set<string>();
      for (const name of names) {
        out.add(name);
        const group = byGroup.get(name);
        for (const mate of group === undefined ? [] : (members.get(group) ?? [])) {
          out.add(mate);
        }
      }
      return [...out];
    };
  };
  return {
    changed: new Set(byName.keys()),
    update: (name) => byName.get(name),
    toGroup: groupExpander(new Map(updates.map((u) => [u.packageName, u.group]))),
    toLockstepGroup: groupExpander(
      new Map(updates.map((u) => [u.packageName, isLockstep(u, groups) ? u.group : undefined])),
    ),
    toGraduationGroup: groupExpander(new Map(graduationNames.map((name) => [name, lockstepGroupOf(name, groups)]))),
  };
}

/** The body's held-back ticks, or the manifest's when its editor isn't authorized. */
function heldBackTicks({ body, prior, bodyAuthorized }: SelectionInput): { ticks: Set<string>; denied: boolean } {
  const bodyDeselected = new Set(body?.deselected ?? []);
  if (bodyAuthorized) {
    return { ticks: bodyDeselected, denied: false };
  }
  const manifestDeselected = new Set(prior.deselected ?? []);
  // The manifest holds a held-back primary's whole unit, but only rows with a toggle can differ.
  const bodyRows = new Set(body?.rows ?? []);
  const manifestShown = new Set([...manifestDeselected].filter((name) => bodyRows.has(name)));
  return { ticks: manifestDeselected, denied: !!body && !setsEqual(bodyDeselected, manifestShown) };
}

function heldBack(
  { strategy, updates, groups, primaryConfig }: SelectionInput,
  index: PackageIndex,
  ticks: ReadonlySet<string>,
): { deselected: Set<string>; warnings: string[] } {
  const deselected = new Set<string>();
  const warnings: string[] = [];
  // A residual selection region (e.g. from before the repo switched to sync) must not narrow a sync release.
  if (strategy === 'sync') {
    return { deselected, warnings };
  }
  if (primaryConfig && primaryConfig.selection !== 'granular') {
    // A held-back primary cascades to its whole closure, so groups are never split and the lockstep guard below
    // doesn't apply.
    for (const name of cascadeDeselection(computeHierarchy([...updates], primaryConfig), ticks)) {
      deselected.add(name);
    }
    return { deselected, warnings };
  }
  // A lockstep (fixed/linked) member's untick is ignored, so its row re-renders ticked.
  for (const name of ticks) {
    const update = index.update(name);
    if (!update) {
      continue;
    }
    if (isLockstep(update, groups)) {
      warnings.push(
        `Selection: ignoring held-back \`${name}\` — lockstep group \`${update.group}\` members release together.`,
      );
      continue;
    }
    deselected.add(name);
  }
  return { deselected, warnings };
}

/** The body's channel ticks, or the manifest's when its editor isn't authorized. */
function channelTicks(input: SelectionInput, index: PackageIndex): ChannelTicks & { denied: boolean } {
  const { sync, queued, graduationNames, channelToggle, body, prior } = input;

  // A label renders its graduation ticked, so once the label goes, that rendered tick mustn't count as the user's.
  const priorLabelsApplied = prior.labels.conflicts.length === 0;
  const priorLabelGraduated = (name: string): boolean =>
    priorLabelsApplied &&
    (!!prior.labels.stable || shouldMatchPackageTargets(name, [...(prior.labels.graduate ?? [])]));
  const priorForced = new Set([
    ...index.toGraduationGroup(graduationNames.filter(priorLabelGraduated)),
    ...index.toLockstepGroup([...index.changed].filter(priorLabelGraduated)),
  ]);
  const priorSyncForced = priorLabelsApplied && !!prior.labels.stable;
  // The sync checkbox looks the same with or without queued changes, so a tick given with none lapses once some arrive.
  const priorSyncLapsed = sync && queued && (prior.graduationRows?.length ?? 0) > 0;
  const userTicks = (names: Iterable<string>, among: Iterable<string>): string[] => {
    const allowed = new Set(among);
    return [...names].filter((name) => allowed.has(name) && !priorForced.has(name));
  };

  // Only the prerelease toggles need channelToggle.
  const bodyChannel = body?.channel ?? { prereleased: [], graduated: [], ungraduated: [], graduationRows: [] };
  const prereleased = channelToggle ? [...bodyChannel.prereleased] : [];
  // A residual toggle (e.g. from before the repo switched to sync) must not graduate a sync release.
  const graduatable = sync ? [] : input.graduatable;
  const toggleTicks = userTicks(bodyChannel.graduated, graduatable);
  // Every toggle of a graduated package or lockstep group is shown ticked, so unticking any of them ungraduates it.
  const untickedToggles = bodyChannel.ungraduated.filter((name) => prior.graduated?.includes(name));
  const untickedGroups = new Set(index.toLockstepGroup(untickedToggles));
  const graduated = index.toLockstepGroup(toggleTicks.filter((name) => !untickedGroups.has(name)));
  const rowTicks = userTicks([...bodyChannel.graduated, ...bodyChannel.graduationRows], graduationNames);
  // Ticking any member's row graduates its group, so unticking any member's row ungraduates it.
  const bodyRowTicks = new Set(rowTicks);
  const untickedRows = (prior.graduationRows ?? []).filter(
    (name) => graduationNames.includes(name) && !bodyRowTicks.has(name),
  );
  const ungraduated = new Set(index.toGraduationGroup(untickedRows));
  const graduationRows = rowTicks.filter((name) => !ungraduated.has(name));
  const syncGraduation = !!body?.syncGraduation && !priorSyncForced && !priorSyncLapsed;
  if (input.bodyAuthorized) {
    return { prereleased, graduated, graduationRows, syncGraduation, denied: false };
  }

  // The manifest stores group-expanded sets but the body holds raw ticks, so expand the body before comparing or
  // untoggled group-mates misfire the notice.
  const manifestGraduated = prior.graduated ?? [];
  const manifestRowTicks = new Set(prior.graduationRows ?? []);
  const manifest: ChannelTicks = {
    prereleased: channelToggle ? [...(prior.prereleased ?? [])] : [],
    graduated: userTicks(
      manifestGraduated.filter((name) => !manifestRowTicks.has(name)),
      index.toLockstepGroup(graduatable),
    ),
    graduationRows: userTicks(manifestGraduated, graduationNames),
    syncGraduation: sync && manifestGraduated.length > 0 && !priorSyncForced && !priorSyncLapsed,
  };
  const prereleaseChanged = !setsEqual(new Set(index.toGroup(prereleased)), new Set(manifest.prereleased));
  // Only an added graduate toggle triggers the notice.
  const graduateAdded = graduated.some((name) => !manifest.graduated.includes(name));
  const rowsChanged = !setsEqual(new Set(index.toGraduationGroup(graduationRows)), new Set(manifest.graduationRows));
  const syncChanged = input.syncGraduationOffered && syncGraduation !== manifest.syncGraduation;
  return { ...manifest, denied: !!body && (prereleaseChanged || graduateAdded || rowsChanged || syncChanged) };
}

export function decideSelection(input: SelectionInput): SelectionDecision {
  const { updates, graduationNames, labels } = input;
  const index = packageIndex(input);
  const heldBackSelection = heldBackTicks(input);
  const { deselected, warnings } = heldBack(input, index, heldBackSelection.ticks);
  const channel = channelTicks(input, index);
  const denied: DeniedChange[] = [];
  if (heldBackSelection.denied) {
    denied.push('selection');
  }
  if (channel.denied) {
    denied.push('channel');
  }

  const prereleaseScope = index.toGroup(channel.prereleased.filter((n) => !deselected.has(n)));
  const labelGraduatedRows = graduationNames.filter(
    (name) => !!labels.stable || shouldMatchPackageTargets(name, [...(labels.graduate ?? [])]),
  );
  const graduationRows = new Set(index.toGraduationGroup([...channel.graduationRows, ...labelGraduatedRows]));
  const graduateTargets = [
    ...new Set([...(labels.graduate ?? []), ...channel.graduated.filter((n) => !deselected.has(n)), ...graduationRows]),
  ];
  // Targets can be globs (`graduate:@scope/*`); expand them so the conflict check drops only the packages a
  // prerelease toggle also names, not the whole glob.
  const graduateAll = [...index.changed, ...graduationNames].filter((name) =>
    shouldMatchPackageTargets(name, graduateTargets),
  );
  const { graduate, conflicts } = resolveChannelConflicts(graduateAll, prereleaseScope);
  if (conflicts.length > 0) {
    warnings.push(
      `Selection: ${conflicts.map((name) => `\`${name}\``).join(', ')} set to prerelease and graduate at ` +
        'once — the prerelease toggle wins; remove the graduate label to graduate to stable instead.',
    );
  }

  return {
    deselected,
    allHeldBack:
      updates.length > 0 &&
      updates.every((u) => deselected.has(u.packageName)) &&
      graduate.every((name) => deselected.has(name)),
    ticks: {
      prereleased: channel.prereleased,
      graduated: channel.graduated,
      graduationRows,
      syncGraduation: !!labels.stable || (input.syncGraduationOffered && channel.syncGraduation),
    },
    write: { graduate, prereleaseScope },
    denied,
    warnings,
  };
}
