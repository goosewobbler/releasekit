import type { Package } from '@manypkg/get-packages';
import { shouldMatchPackageTargets, type WorkspaceDependencyGraph } from '@releasekit/core';
import type { Config } from '../types.js';
import { log } from '../utils/logging.js';
import { isGroupMode } from './groupResolution.js';
import { PrerequisiteScope } from './prerequisiteScope.js';
import type { Workspace } from './workspace.js';

export interface ReleaseRequest {
  targets: string[];
  /** Overrides every inclusion, prerequisites too (see VersionRunOptions.exclude). */
  exclude: string[];
  /** Set to release the targets' changed dependencies with them. */
  prerequisites?: { graph: WorkspaceDependencyGraph; changed: (name: string) => boolean };
}

export interface ReleaseSelection {
  packages: Package[];
  /** The request's targets, widened by any prerequisites. */
  targets: string[];
  prerequisites?: PrerequisiteScope;
}

export function selectRelease(
  workspace: Pick<Workspace, 'candidates' | 'releasable'>,
  config: Config,
  { targets, exclude, prerequisites: dependencies }: ReleaseRequest,
): ReleaseSelection {
  let prerequisites: PrerequisiteScope | undefined;
  // Resolved from every candidate before the targets filter below, so a prerequisite outside the targets survives.
  if (dependencies && targets.length > 0) {
    prerequisites = PrerequisiteScope.resolve(
      dependencies.graph,
      workspace.candidates,
      config,
      targets,
      dependencies.changed,
    );
    targets = prerequisites.targets;
  }

  let packages = workspace.releasable;
  // Group versioning filters targets itself: it needs full membership to expand a `--target` on part of an atomic
  // group to the whole group.
  if (targets.length > 0 && !isGroupMode(config)) {
    const before = packages.length;
    packages = packages.filter((pkg) => shouldMatchPackageTargets(pkg.packageJson.name, targets));
    log(`Runtime targets filter: ${before} → ${packages.length} packages`, 'info');
  }
  // The targets matched nothing, and the filter above reads an empty target list as every package.
  if (prerequisites && targets.length === 0) {
    log('Prerequisites: the targets match no package, so nothing is released', 'warning');
    packages = [];
  }
  if (exclude.length > 0) {
    const excluded = new Set(exclude);
    const before = packages.length;
    packages = packages.filter((pkg) => !excluded.has(pkg.packageJson.name));
    log(`Exclude filter: ${before} → ${packages.length} packages`, 'info');
  }
  return { packages, targets, ...(prerequisites ? { prerequisites } : {}) };
}
