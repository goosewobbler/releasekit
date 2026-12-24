import {
  isPrerelease,
  sharedPackageEntriesOf,
  shouldMatchPackageTargets,
  shownBundledEntries,
  type VersionBundledPackage,
  type VersionBundledRelease,
  type VersionChangelogEntry,
  type VersionOutput,
  type WorkspaceDependencyGraph,
} from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { changelogEntriesOf, readCommitRange, recordCommits } from '../changelog/commitParser.js';
import { recordedReleases } from '../record/history.js';
import type { VersionRecord } from '../record/recordFile.js';
import { versionRecordKey, versionRecordPath } from '../record/versionRecord.js';
import type { Config, CurrentVersion } from '../types.js';
import { resolveCommitScope } from '../utils/commitScope.js';
import { formatTag, formatVersionPrefix } from '../utils/formatting.js';
import { setBundled } from '../utils/jsonOutput.js';
import { log } from '../utils/logging.js';
import { type GroupResolution, resolveGroups } from './groupResolution.js';
import type { EntryLabeller } from './packageScope.js';
import type { Workspace } from './workspace.js';
import { buildWorkspaceGraph } from './workspaceGraph.js';

function isPlaceholder(entry: VersionChangelogEntry, version: string): boolean {
  return entry.synthetic === true || entry.description === `Update version to ${version}`;
}

/** Group-mates, then internal dependencies transitively, without following into another primary. */
export function bundledPackageNames(
  primary: string,
  graph: WorkspaceDependencyGraph,
  groups: GroupResolution,
  isPrimary: (name: string) => boolean,
): string[] {
  const groupMates = groups.groupOf(primary)?.members.map((p) => p.packageJson.name) ?? [];
  const names = new Set(groupMates.filter((name) => name !== primary && !isPrimary(name)));
  const seen = new Set([primary]);
  const visit = (name: string) => {
    for (const dep of graph.getInternalDependencies(name)) {
      if (seen.has(dep) || isPrimary(dep)) {
        continue;
      }
      seen.add(dep);
      names.add(dep);
      visit(dep);
    }
  };
  visit(primary);
  return [...names];
}

/**
 * Where a primary's previous release sits: its last stable one for a stable release, else its latest prerelease.
 * `undefined` on a first release.
 */
function previousReleaseAt(current: CurrentVersion, version: string): string | undefined {
  if (!current.recorded || isPrerelease(version) || !isPrerelease(current.version)) {
    return current.at;
  }
  return current.lastStable?.at ?? current.at;
}

/**
 * Records on each releasing primary the group-mates and dependencies released since its previous release, and stores
 * their earlier releases once, read from the version record's history. Sync releases and first releases bundle nothing.
 */
export async function recordBundledReleases(
  output: VersionOutput,
  workspace: Pick<Workspace, 'root' | 'discovered' | 'releasable'>,
  config: Config,
  record: VersionRecord,
  label: EntryLabeller,
  git: Git = createGitCli(),
): Promise<void> {
  const { root: repoRoot, discovered: packages } = workspace;
  const releasableDirs = workspace.releasable.map((p) => p.dir);
  const primaryPatterns = config.primaryPackages ?? [];
  // A PR preview's `baseRef` run isn't a release.
  if (primaryPatterns.length === 0 || config.baseRef) {
    return;
  }
  if (output.strategy !== 'async' && output.strategy !== 'group') {
    return;
  }

  const isPrimary = (name: string) => shouldMatchPackageTargets(name, primaryPatterns);
  const graph = buildWorkspaceGraph(packages);
  // Every discovered package, so a group-mate held back from this run still has its earlier releases bundled.
  const groups = resolveGroups(config, packages);
  const byName = new Map(packages.map((p) => [p.packageJson.name, p]));
  const thisRun = new Map(output.changelogs.map((c) => [c.packageName, c]));
  const primaries = output.changelogs.flatMap((primary) => {
    const pkg = isPrimary(primary.packageName) ? byName.get(primary.packageName) : undefined;
    const since = pkg ? previousReleaseAt(record.current(pkg, config), primary.version) : undefined;
    return since ? [{ primary, since }] : [];
  });
  if (primaries.length === 0) {
    return;
  }
  const history = await recordedReleases(repoRoot, record.snapshot(), git);
  const skip = await recordCommits(versionRecordPath(repoRoot), repoRoot, git);
  const releases = new Map<string, VersionBundledRelease>();
  // A group member's tag always names it.
  const tagOf = (name: string, version: string) =>
    formatTag(
      version,
      formatVersionPrefix(config.versionPrefix),
      name,
      config.tagTemplate,
      !!config.packageSpecificTags || groups.groupOf(name) !== undefined,
    );
  const bundledByPrimary = new Map<string, VersionBundledPackage[]>();
  const ancestry = new Map<string, Promise<boolean>>();
  const isAncestor = (commit: string, of: string): Promise<boolean> => {
    const key = `${commit}..${of}`;
    let known = ancestry.get(key);
    if (!known) {
      known = git.isAncestor(commit, of, repoRoot);
      ancestry.set(key, known);
    }
    return known;
  };
  const recordedAts = [...new Set([...history.values()].flatMap((list) => list.map((release) => release.at)))];
  /** The newest of `commits` in `at`'s history, `at` aside. Releases on diverged branches aren't ordered: one is taken. */
  const newestBefore = async (commits: string[], at: string): Promise<string | undefined> => {
    const earlier: string[] = [];
    for (const commit of new Set(commits)) {
      // Strictly earlier: the same commit can be written as a short and a full SHA.
      if ((await isAncestor(commit, at)) && !(await isAncestor(at, commit))) {
        earlier.push(commit);
      }
    }
    return earlier.length > 1 ? (await git.independent(earlier, repoRoot))[0] : earlier[0];
  };

  const releasesSince = async (
    name: string,
    since: string,
    includes: (release: VersionBundledRelease, earlier: readonly string[]) => boolean,
  ): Promise<string[]> => {
    const pkg = byName.get(name);
    if (!pkg) {
      return [];
    }
    const recorded = history.get(versionRecordKey(repoRoot, pkg.dir)) ?? [];
    // A release in this run covers its own range: a graduation's earlier prereleases are already in it.
    const ownRange = thisRun.get(name)?.revisionRange;
    const ownStart = ownRange?.includes('..') ? ownRange.split('..')[0] : undefined;
    // Matches the scope each strategy gives the package's own changelog.
    const scope = resolveCommitScope(pkg.dir, config, {
      repoRoot,
      releasableDirs,
      ignorePaths: output.strategy === 'group',
    }).scope;

    const versions: string[] = [];
    for (const { version, at } of recorded) {
      // A release whose commit isn't in this history (a rewritten branch, a clone without it) can't be ranged.
      if ((await isAncestor(at, since)) || !(await isAncestor(at, 'HEAD'))) {
        continue;
      }
      if (ownRange && !(ownStart && (await isAncestor(at, ownStart)))) {
        continue;
      }
      const key = `${name}@${version}`;
      if (!releases.has(key)) {
        // A package's first recorded release starts at the newest earlier release of any package, as a first tag did.
        const ownPrevious = await newestBefore(
          recorded.map((release) => release.at),
          at,
        );
        const previous = ownPrevious ?? (await newestBefore(recordedAts, at));
        const revisionRange = previous ? `${previous}..${at}` : at;
        const entries = await readCommitRange(pkg.dir, revisionRange, config.preset, scope, { skip, git }).then(
          (range) => changelogEntriesOf(range.commits).filter((e) => !isPlaceholder(e, version)),
          (error: unknown) => {
            // One unreadable range costs only its own section.
            log(
              `Couldn't read ${key}'s commits (${revisionRange}): ${error instanceof Error ? error.message : error}`,
              'warning',
            );
            return [];
          },
        );
        const tag = tagOf(name, version);
        // The first recorded release can cover older ones that its own notes don't, so it isn't linked.
        const linkable = !!ownPrevious && (await git.refExists(`refs/tags/${tag}`, repoRoot));
        releases.set(key, {
          packageName: name,
          version,
          ...(linkable ? { tag } : {}),
          entries: entries.map((entry) => label(name, entry)),
        });
      }
      const release = releases.get(key);
      if (release && includes(release, versions)) {
        versions.push(version);
      }
    }
    return versions;
  };

  for (const { primary, since } of primaries) {
    const primaryNotes = {
      packageName: primary.packageName,
      entries: primary.entries,
      projectWide: sharedPackageEntriesOf(primary, output.sharedEntries ?? []),
    };
    const bundled: VersionBundledPackage[] = [];
    for (const name of bundledPackageNames(primary.packageName, graph, groups, isPrimary)) {
      const includes = (
        release: { version: string; entries: readonly VersionChangelogEntry[] },
        earlier: readonly string[],
      ) => {
        // A stable primary's notes list earlier prereleases under this version, so it counts even with no changes itself.
        const graduates =
          !isPrerelease(primary.version) && !isPrerelease(release.version) && isPrerelease(earlier.at(-1) ?? '');
        return graduates || shownBundledEntries(release, primaryNotes).length > 0;
      };
      const versions = await releasesSince(name, since, includes);
      const own = thisRun.get(name);
      if (own && includes(own, versions)) {
        versions.push(own.version);
      }
      if (versions.length > 0) {
        bundled.push({ packageName: name, versions });
      }
    }
    if (bundled.length > 0) {
      bundledByPrimary.set(primary.packageName, bundled);
    }
  }

  const used = new Set(
    [...bundledByPrimary.values()].flatMap((b) => b.flatMap((p) => p.versions.map((v) => `${p.packageName}@${v}`))),
  );
  setBundled(
    bundledByPrimary,
    [...releases.entries()].filter(([key]) => used.has(key)).map(([, release]) => release),
  );
}
