import type { Package } from '@manypkg/get-packages';
import { resolvePrerequisites, shouldMatchPackageTargets, type WorkspaceDependencyGraph } from '@releasekit/core';
import type { Config } from '../types.js';
import { resolveGroups } from './groupResolution.js';

export interface PrerequisiteTargets {
  /** Every package that will release: group-expanded explicit targets ∪ derived prerequisites. */
  targets: string[];
  /** The packages the bump/prerelease/stable override applies to (the group-expanded explicit set). */
  overrideScope: string[];
  /** For each derived prerequisite, the (group-expanded) target(s) that pulled it in. */
  prerequisiteOf: Record<string, string[]>;
}

export function resolvePrerequisiteTargets(
  graph: WorkspaceDependencyGraph,
  packages: Package[],
  config: Config,
  explicitTargets: string[],
  isChanged: (name: string) => boolean,
): PrerequisiteTargets {
  const explicitNames = packages
    .map((p) => p.packageJson.name)
    .filter((name) => shouldMatchPackageTargets(name, explicitTargets));

  // Expand each explicit target to its whole group, regardless of sync mode - the override is
  // meant for the declared coordination set, and prerequisite derivation starts from that set.
  const resolution = resolveGroups(config, packages);
  const overrideSet = new Set(explicitNames);
  for (const name of explicitNames) {
    const group = resolution.groupOf(name);
    if (group) {
      for (const member of group.members) {
        overrideSet.add(member.packageJson.name);
      }
    }
  }

  const candidateDeps = new Set<string>();
  for (const name of overrideSet) {
    for (const dep of graph.transitiveDependencies(name)) {
      candidateDeps.add(dep);
    }
  }
  const changed = [...candidateDeps].filter((name) => isChanged(name));

  const { targetSet, prerequisiteOf } = resolvePrerequisites(graph, [...overrideSet], changed);
  return { targets: [...targetSet], overrideScope: [...overrideSet], prerequisiteOf };
}

export function resolveReleasedPrerequisites(
  graph: WorkspaceDependencyGraph,
  packages: Package[],
  config: Config,
  targets: string[],
  releasing: string[],
  prerequisiteOf: Record<string, string[]>,
  isChanged: (name: string) => boolean,
): Pick<PrerequisiteTargets, 'targets' | 'prerequisiteOf'> {
  const selected = new Set([...targets, ...releasing]);
  const resolution = resolveGroups(config, packages);
  const overrideSet = new Set(config.overrideScope ?? []);
  const originsOf = (name: string): string[] => {
    if (overrideSet.has(name)) {
      return [name];
    }
    if (prerequisiteOf[name]) {
      return prerequisiteOf[name];
    }
    // An atomic group-mate has no direct dependency edge from the target; its releasing member carries the origin.
    return [
      ...new Set(
        (resolution.groupOf(name)?.members ?? []).flatMap((member) => {
          const memberName = member.packageJson.name;
          return overrideSet.has(memberName) ? [memberName] : (prerequisiteOf[memberName] ?? []);
        }),
      ),
    ];
  };
  const derived: Record<string, string[]> = {};
  const addOrigins = (name: string, origins: string[]): void => {
    const merged = [...new Set([...(derived[name] ?? prerequisiteOf[name] ?? []), ...origins])];
    if (merged.length > 0) {
      derived[name] = merged;
    }
  };

  const changed = new Set<string>();
  for (const name of releasing) {
    for (const dep of graph.transitiveDependencies(name)) {
      if (!isChanged(dep)) {
        continue;
      }
      if (!selected.has(dep)) {
        changed.add(dep);
      } else if (prerequisiteOf[dep]) {
        addOrigins(dep, originsOf(name));
      }
    }
  }

  const resolved = resolvePrerequisites(graph, releasing, changed);
  for (const name of resolved.prerequisites) {
    addOrigins(name, (resolved.prerequisiteOf[name] ?? []).flatMap(originsOf));
  }
  return { targets: resolved.prerequisites, prerequisiteOf: derived };
}
