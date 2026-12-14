import type { Package } from '@manypkg/get-packages';
import { resolvePrerequisites, shouldMatchPackageTargets, type WorkspaceDependencyGraph } from '@releasekit/core';
import type { Config } from '../types.js';
import { type GroupResolution, resolveGroups } from './groupResolution.js';

export class PrerequisiteScope {
  /** The packages the bump/prerelease/stable override applies to (the group-expanded explicit set). */
  readonly overrideScope: string[];
  private readonly overrideSet: Set<string>;
  private readonly targetList: string[];
  private origins: Record<string, string[]>;
  private readonly graph: WorkspaceDependencyGraph;
  private readonly groups: GroupResolution;
  private readonly isChanged: (name: string) => boolean;

  private constructor(
    graph: WorkspaceDependencyGraph,
    groups: GroupResolution,
    isChanged: (name: string) => boolean,
    overrideSet: Set<string>,
    targets: string[],
  ) {
    this.graph = graph;
    this.groups = groups;
    this.isChanged = isChanged;
    this.overrideSet = overrideSet;
    this.overrideScope = [...overrideSet];
    this.targetList = targets;
    this.origins = this.traceOrigins(new Set(targets));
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

    const { targetSet } = resolvePrerequisites(graph, [...overrideSet], changed);
    return new PrerequisiteScope(graph, groups, isChanged, overrideSet, [...targetSet]);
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
        const inRelease = new Set([...this.targetList, ...releasing]);
        this.origins = this.traceOrigins(inRelease);
        return inRelease.size;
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
    return resolvePrerequisites(this.graph, releasing, changed).prerequisites;
  }

  /**
   * Each prerequisite's origins are the explicit targets that reach it. A package reaches the prerequisites it
   * depends on, and a member of a fixed or independent group reaches the group-mates releasing with it.
   */
  private traceOrigins(inRelease: Set<string>): Record<string, string[]> {
    const prerequisites = new Set(this.targetList.filter((name) => !this.overrideSet.has(name)));
    const origins: Record<string, string[]> = {};
    for (const target of this.overrideSet) {
      const reached = new Set<string>();
      const queue = [target];
      for (const name of queue) {
        const group = this.groups.groupOf(name);
        const mates = group && group.sync !== 'linked' ? group.members.map((m) => m.packageJson.name) : [];
        const next = [
          ...[...this.graph.transitiveDependencies(name)].filter((dep) => prerequisites.has(dep)),
          ...mates.filter((mate) => inRelease.has(mate)),
        ];
        // An explicit target's group-mates are explicit targets too, and trace their own origins.
        for (const pkg of next) {
          if (!reached.has(pkg) && !this.overrideSet.has(pkg)) {
            reached.add(pkg);
            queue.push(pkg);
          }
        }
      }
      for (const name of reached) {
        if (prerequisites.has(name)) {
          origins[name] = [...(origins[name] ?? []), target];
        }
      }
    }
    return origins;
  }
}
