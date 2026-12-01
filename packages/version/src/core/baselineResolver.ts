import { getNearestReachableTag } from '../git/tagsAndBranches.js';

export interface BaselineResolverOptions {
  /** Advisory standing-PR base SHA. Overrides the floor. */
  baseRef?: string;
  sharedFloorCwd?: string;
  /**
   * How the shared floor (C) bounds the run's project-wide entries (standing PR, root changelog). `'union'`: each
   * package contributes its own range, so the floor is the oldest baseline. `'sinceLastRelease'`: the single global
   * nearest-reachable tag, so global commits don't recur. A package's own notes use its own range instead.
   */
  sharedChangelogFloor?: 'union' | 'sinceLastRelease';
}

/**
 * Owns the repo-level shared floor (C): the range a run's project-wide entries are collected from. It bounds a
 * package's whole-history range by the nearest reachable tag. See `CONTEXT.md` for the baseline notions.
 *
 * Constructed once per version run so the shared floor is computed once and reused across packages.
 */
export class BaselineResolver {
  private sharedBaselineRange: string | undefined;

  constructor(private readonly opts: BaselineResolverOptions) {}

  /** Repo-level shared floor (C): the range for project-wide "shared" entries (CI, infra, shared packages). */
  async sharedFloor(perPackageRange: string): Promise<string> {
    if (this.opts.baseRef) {
      return perPackageRange;
    }
    if (this.opts.sharedChangelogFloor === 'sinceLastRelease') {
      return this.nearestReachableRange();
    }
    if (perPackageRange !== 'HEAD') {
      return perPackageRange;
    }
    return this.nearestReachableRange();
  }

  private async nearestReachableRange(): Promise<string> {
    if (this.sharedBaselineRange === undefined) {
      const globalTag = await getNearestReachableTag(this.opts.sharedFloorCwd ?? process.cwd());
      this.sharedBaselineRange = globalTag ? `${globalTag}..HEAD` : 'HEAD';
    }
    return this.sharedBaselineRange;
  }
}
