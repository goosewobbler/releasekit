import type { Package } from '@manypkg/get-packages';
import { resolvePrerequisites, shouldMatchPackageTargets, type WorkspaceDependencyGraph } from '@releasekit/core';
import type { Config } from '../types.js';
import { type GroupResolution, resolveGroups } from './groupResolution.js';

export class PrerequisiteScope {
  /** The packages the bump/prerelease/stable override applies to (the group-expanded explicit set). */
  readonly overrideScope: string[];
  private readonly overrideSet: Set<string>;
  private readonly targetList: string[];
  private readonly origins: Record<string, string[]>;
  private readonly graph: WorkspaceDependencyGraph;
  private readonly groups: GroupResolution;
  private readonly isChanged: (name: string) => boolean;

  private constructor(
    graph: WorkspaceDependencyGraph,
    groups: GroupResolution,
    isChanged: (name: string) => boolean,
    overrideSet: Set<string>,
    targets: string[],
    origins: Record<string, string[]>,
  ) {
    this.graph = graph;
    this.groups = groups;
    this.isChanged = isChanged;
    this.overrideSet = overrideSet;
    this.overrideScope = [...overrideSet];
    this.targetList = targets;
    this.origins = origins;
  }

  static resolve(
    graph: WorkspaceDependencyGraph,
    packages: Package[],
    config: Config,
    explicitTargets: string[],
    isChanged: (name: string) => boolean,
  ): PrerequisiteScope {
    const explicitNames = packages
      .map((p) => p.packageJson.name)
      .filter((name) => shouldMatchPackageTargets(name, explicitTargets));

    // Expand each explicit target to its whole group, regardless of sync mode - the override is
    // meant for the declared coordination set, and prerequisite derivation starts from that set.
    const groups = resolveGroups(config, packages);
    const overrideSet = new Set(explicitNames);
    for (const name of explicitNames) {
      for (const member of groups.groupOf(name)?.members ?? []) {
        overrideSet.add(member.packageJson.name);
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
    return new PrerequisiteScope(graph, groups, isChanged, overrideSet, [...targetSet], prerequisiteOf);
  }

  /** The group-expanded explicit targets and their derived prerequisites. */
  get targets(): string[] {
    return [...this.targetList];
  }

  /** For each derived prerequisite, the (group-expanded) target(s) that pulled it in. */
  get prerequisiteOf(): Record<string, string[]> {
    return { ...this.origins };
  }

  /** Adds the changed dependencies of what each plan releases, until a plan adds none. Returns the release count. */
  async expandThrough(plan: (targets: string[]) => Promise<string[]>): Promise<number> {
    while (true) {
      const releasing = await plan(this.targets);
      const added = this.addPrerequisitesOf(releasing);
      if (added.length === 0) {
        return new Set([...this.targetList, ...releasing]).size;
      }
      this.targetList.push(...added);
    }
  }

  private addPrerequisitesOf(releasing: string[]): string[] {
    const inRelease = new Set([...this.targetList, ...releasing]);
    const changed = new Set<string>();
    for (const name of releasing) {
      for (const dep of this.graph.transitiveDependencies(name)) {
        if (this.isChanged(dep) && !inRelease.has(dep)) {
          changed.add(dep);
        }
      }
    }
    const { prerequisites } = resolvePrerequisites(this.graph, releasing, changed);
    this.traceOrigins(releasing, new Set(prerequisites));
    return prerequisites;
  }

  // Repeats until nothing grows: tracing one package can add origins to a group-mate whose dependencies were
  // traced before it.
  private traceOrigins(releasing: string[], added: Set<string>): void {
    let grew = true;
    while (grew) {
      grew = false;
      for (const name of releasing) {
        for (const dep of this.graph.transitiveDependencies(name)) {
          const current = this.origins[dep];
          if (!current && !added.has(dep)) {
            continue;
          }
          const merged = new Set([...(current ?? []), ...this.originsOf(name)]);
          if (merged.size > (current?.length ?? 0)) {
            this.origins[dep] = [...merged];
            grew = true;
          }
        }
      }
    }
  }

  private originsOf(name: string): string[] {
    if (this.overrideSet.has(name)) {
      return [name];
    }
    const own = this.origins[name] ?? [];
    const group = this.groups.groupOf(name);
    if (!group || group.sync === 'linked') {
      return own;
    }
    // An atomic group releases all its members together, so a member also releases for its group-mates' origins.
    // Override scope covers whole groups, so none of these members is in it.
    return [...new Set([...own, ...group.members.flatMap((member) => this.origins[member.packageJson.name] ?? [])])];
  }
}
