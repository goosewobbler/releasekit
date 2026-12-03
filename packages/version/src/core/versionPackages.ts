import fs from 'node:fs';
import * as path from 'node:path';
import type { Package } from '@manypkg/get-packages';
import type { VersionChangelogEntry } from '@releasekit/core';
import { shouldMatchPackageTargets, shouldProcessPackage } from '@releasekit/core';
import semver from 'semver';
import {
  type CommitRange,
  changelogEntriesOf,
  extractRepoLevelChangelogEntries,
  readCommitRange,
  recordCommits,
  recordCommitsWithChanges,
  uncountedMerges,
} from '../changelog/commitParser.js';
import { inHistory } from '../git/tagsAndBranches.js';
import { updatePackageVersion } from '../package/packageManagement.js';
import type { VersionRecord } from '../record/recordFile.js';
import { VERSION_RECORD_FILE, versionRecordPath } from '../record/versionRecord.js';
import type { Config, CurrentVersion } from '../types.js';
import { formatReleaseCommitMessage, type ReleasedPackage } from '../utils/commitMessage.js';
import { resolveCommitScope } from '../utils/commitScope.js';
import { formatTag, formatVersionPrefix } from '../utils/formatting.js';
import {
  addBaselineTag,
  addChangelogData,
  addTag,
  setAllPackageUpdateActions,
  setAllPackageUpdatePreviousVersions,
  setCommitMessage,
  setPackageUpdateAction,
  setPackageUpdateGroup,
  setPackageUpdatePreviousVersion,
  setPackageUpdateTag,
  setSharedEntries,
  setVersioningStrategy,
} from '../utils/jsonOutput.js';
import { log } from '../utils/logging.js';
import { checkManifestToBump, hasManifestToBump, updateNativeManifests } from '../utils/manifestUpdates.js';
import { resolveVersionAction } from '../utils/versionAction.js';
import {
  expandTargetsForAtomicGroups,
  hasExplicitGroups,
  type ResolvedGroup,
  resolveGroups,
} from './groupResolution.js';
import { computeGroup, type GroupComputation, type PackagePlan } from './groupVersion.js';
import { calculateVersion } from './versionCalculator.js';
import type { PackagesWithRoot } from './versionEngine.js';

type ChangelogEntry = VersionChangelogEntry;

/** The version output's `strategy`, per ADR 0009. */
export type StrategyLabel = 'sync' | 'group' | 'async';

export function strategyLabel(config: Pick<Config, 'sync' | 'groups'>): StrategyLabel {
  if (config.sync) {
    return 'sync';
  }
  return hasExplicitGroups(config) ? 'group' : 'async';
}

/**
 * Where project-wide entries come from. Only async releases record them; groups don't yet:
 * https://github.com/goosewobbler/releasekit/issues/1004
 */
interface SharedEntryScopes {
  workspaceRoot: string;
  packageOwnedDirs: string[];
  sharedPackageDirs: string[];
  entries: Map<string, ChangelogEntry>;
}

interface RunContext {
  config: Config;
  record: VersionRecord;
  repoRoot: string;
  formattedPrefix: string;
  recordCommits: () => Promise<Set<string>>;
  /** Hand edits of the record that changed other files too, by subject. */
  recordCommitsWithChanges: () => Promise<Map<string, string>>;
  /** Commits already warned about, so each is named once a run. */
  warnedCommits: Set<string>;
  /** Group mode bumps only a package's own manifests, so it ignores `cargo.paths` and `pub.paths`. */
  ignorePaths: boolean;
  newestRelease: () => Promise<string>;
  shared?: SharedEntryScopes;
}

const DEFAULT_COMMIT_MESSAGE = 'chore: release';
// biome-ignore lint/suspicious/noTemplateCurlyInString: a commit-message template, filled in by formatReleaseCommitMessage
const SYNC_COMMIT_MESSAGE = 'chore: release ${packageName} v${version}';

/**
 * Each group releases together, and every other package on its own. `sync: true` is one fixed group of every package.
 */
export async function versionPackages(
  config: Config,
  packages: PackagesWithRoot,
  record: VersionRecord,
  targets: string[] = [],
  candidates: Package[] = packages.packages,
): Promise<void> {
  const label = strategyLabel(config);
  setVersioningStrategy(label);
  log(`Versioning ${packages.packages.length} package(s) as ${label}`, 'info');

  const ctx = await createContext(config, packages, record, label);
  if (config.baseRef && !(await inHistory(config.baseRef, ctx.repoRoot))) {
    throw new Error(
      `The base commit ${config.baseRef} isn't in this checkout's history. Fetch it, or the full history.`,
    );
  }
  const resolution = resolveGroups(config, packages.packages);
  // Discovery applied the targets in sync mode.
  const expanded = label === 'sync' ? [] : expandTargetsForAtomicGroups(resolution, targets).targets;
  const targeted = (pkg: Package): boolean =>
    expanded.length === 0 || shouldMatchPackageTargets(pkg.packageJson.name, expanded);

  const released: ReleasedPackage[] = [];
  let sharedVersion: string | undefined;
  for (const group of resolution.groups) {
    if (group.implicit) {
      const result = await releaseSyncGroup(ctx, packages, candidates);
      if (result) {
        released.push(...result.released);
        sharedVersion = result.version;
      }
      continue;
    }
    released.push(...(await versionGroup(ctx, group, targeted)));
  }
  for (const pkg of resolution.ungrouped) {
    if (!targeted(pkg) || !shouldProcess(pkg, config)) {
      continue;
    }
    const result = await releasePackage(ctx, pkg);
    if (result) {
      released.push(result);
    }
  }

  if (ctx.shared) {
    setSharedEntries([...ctx.shared.entries.values()]);
  }

  if (released.length === 0 && !sharedVersion) {
    log('No packages required a version update.', 'info');
    return;
  }
  const template = config.commitMessage || (label === 'sync' ? SYNC_COMMIT_MESSAGE : DEFAULT_COMMIT_MESSAGE);
  setCommitMessage(
    formatReleaseCommitMessage(template, released, { versionPrefix: config.versionPrefix, version: sharedVersion }),
  );
  log(`Prepared ${released.length} package(s): ${released.map((p) => `${p.name}@${p.version}`).join(', ')}`, 'success');
}

async function createContext(
  config: Config,
  packages: PackagesWithRoot,
  record: VersionRecord,
  label: StrategyLabel,
): Promise<RunContext> {
  const repoRoot = packages.root ?? process.cwd();
  const formattedPrefix = formatVersionPrefix(config.versionPrefix);
  const shared = label === 'async' ? sharedEntryScopes(config, packages.packages, repoRoot) : undefined;
  return {
    config,
    record,
    repoRoot,
    formattedPrefix,
    recordCommits: once(() => recordCommits(versionRecordPath(repoRoot), repoRoot)),
    // Only feeds a warning, so a failure here mustn't stop the release.
    recordCommitsWithChanges: once(() =>
      recordCommitsWithChanges(versionRecordPath(repoRoot), repoRoot).catch(() => new Map<string, string>()),
    ),
    warnedCommits: new Set(),
    ignorePaths: label === 'group',
    newestRelease: once(async () => {
      const at = await record.newestAt();
      return at ? `${at}..HEAD` : 'HEAD';
    }),
    // A lone root package owns no directory, so every commit would read as project-wide.
    ...(shared && (shared.packageOwnedDirs.length > 0 || shared.sharedPackageDirs.length > 0) ? { shared } : {}),
  };
}

function sharedEntryScopes(config: Config, packages: Package[], repoRoot: string): SharedEntryScopes {
  // The full workspace, so a commit touching only a non-releasing package isn't misread as repo-level.
  // Falls back to the release set when the engine didn't populate it (e.g. tests).
  const workspace = config.allWorkspacePackages ?? packages.map((p) => ({ name: p.packageJson.name, dir: p.dir }));
  const sharedPackagePatterns = config.sharedPackages ?? [];
  // Commits to a shared package are listed as project-wide. Nested packages are in the list themselves, so no scope
  // excludes them. The workspace root is left out, since owning it would claim every commit.
  const workspaceRoot = path.resolve(repoRoot);
  const ownedDirs = (shared: boolean) =>
    workspace
      .filter((p) => shouldMatchPackageTargets(p.name, sharedPackagePatterns) === shared)
      .flatMap((p) => resolveCommitScope(p.dir, config, { repoRoot, releasableDirs: [] }).scope)
      .filter((dir) => dir !== workspaceRoot);
  return {
    workspaceRoot,
    packageOwnedDirs: ownedDirs(false),
    sharedPackageDirs: ownedDirs(true),
    entries: new Map(),
  };
}

function shouldProcess(pkg: Package, config: Config): boolean {
  return shouldProcessPackage(pkg.packageJson.name, config.skip);
}

/** A package's range: after the commit its last release was computed at, or its last stable one on a graduation. */
function rangeOf(config: Config, current: CurrentVersion, nextVersion?: string): string {
  const graduating = !!nextVersion && !!semver.prerelease(current.version) && !semver.prerelease(nextVersion);
  const from = config.baseRef ?? (graduating ? current.lastStable?.at : current.at);
  return from ? `${from}..HEAD` : 'HEAD';
}

/** The tag of the release a changelog follows: the last stable one on a graduation, if there is one. */
function previousTagOf(
  current: CurrentVersion,
  nextVersion: string,
  tagOf: (version: string) => string,
): string | null {
  if (!current.recorded || current.inherited) {
    return null;
  }
  const graduating = !!semver.prerelease(current.version) && !semver.prerelease(nextVersion);
  return tagOf(graduating && current.lastStable ? current.lastStable.version : current.version);
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => {
    result ??= fn();
    return result;
  };
}

async function readRange(
  ctx: RunContext,
  name: string | undefined,
  dir: string,
  revisionRange: string,
  scope: string[],
): Promise<CommitRange> {
  try {
    const skip = await ctx.recordCommits();
    const [range, merges] = await Promise.all([
      readCommitRange(dir, revisionRange, ctx.config.preset, scope, { skip }),
      // Only feeds a warning, so a failure here mustn't stop the release. A whole-history range has no release before it
      // to lose a bump against.
      revisionRange === 'HEAD' ? [] : uncountedMerges(dir, revisionRange, ctx.config.preset, scope).catch(() => []),
    ]);
    for (const { hash, subject } of merges.filter((merge) => !ctx.warnedCommits.has(merge.hash))) {
      ctx.warnedCommits.add(hash);
      log(
        `"${subject}" is a merge commit, and the commits it merges into ${name ?? 'the release'} call for a smaller ` +
          'bump, so its own bump is lost. Squash or rebase merges, or use conventional commit messages on the branch.',
        'warning',
      );
    }
    await warnRecordEdits(ctx, range.skipped);
    return range;
  } catch (error) {
    throw new Error(
      `Couldn't read the commits of ${name ?? 'the release'} (${revisionRange}): ${error instanceof Error ? error.message : error}`,
      { cause: error },
    );
  }
}

/** Warns about each of `skipped`, commits a range left out, that changes other files as well as the record. */
async function warnRecordEdits(ctx: RunContext, skipped: string[]): Promise<void> {
  const withChanges = skipped.length > 0 ? await ctx.recordCommitsWithChanges() : new Map<string, string>();
  for (const hash of skipped.filter((commit) => withChanges.has(commit) && !ctx.warnedCommits.has(commit))) {
    ctx.warnedCommits.add(hash);
    log(
      `"${withChanges.get(hash)}" changes releasekit.versions.json, so none of its changes count towards a release. ` +
        'Edit the record in a commit of its own.',
      'warning',
    );
  }
}

/** The version a package would bump to on its own, from its commits since its last release. */
async function planPackage(ctx: RunContext, pkg: Package, current: CurrentVersion): Promise<PackagePlan> {
  const { config, formattedPrefix } = ctx;
  const { scope: commitScope, pathsError } = resolveCommitScope(pkg.dir, config, {
    repoRoot: ctx.repoRoot,
    ignorePaths: ctx.ignorePaths,
  });
  const revisionRange = rangeOf(config, current);
  const load = once(() => readRange(ctx, pkg.packageJson.name, pkg.dir, revisionRange, commitScope));
  const ownNext = await calculateVersion(config, {
    versionPrefix: formattedPrefix,
    prereleaseIdentifier: config.prereleaseIdentifier,
    path: pkg.dir,
    name: pkg.packageJson.name,
    type: config.type,
    current,
    commits: load,
  });

  return {
    pkg,
    baseline: current.version,
    current,
    revisionRange,
    load,
    ownNext,
    changed: !!ownNext,
    commitScope,
    ...(pathsError ? { pathsError } : {}),
  };
}

/**
 * The range a release's project-wide entries come from. Under `union` each package contributes its own range, and one
 * without an entry takes the newest release in the record; under `sinceLastRelease` every package does.
 */
async function sharedRange(ctx: RunContext, revisionRange: string): Promise<string> {
  if (ctx.config.baseRef) {
    return revisionRange;
  }
  if (ctx.config.sharedChangelogFloor !== 'sinceLastRelease' && revisionRange !== 'HEAD') {
    return revisionRange;
  }
  return ctx.newestRelease();
}

function bumpManifests(ctx: RunContext, pkg: Package, version: string): void {
  const { config } = ctx;
  const name = pkg.packageJson.name;
  const packageJsonPath = path.join(pkg.dir, 'package.json');
  if (config.npm?.enabled !== false && fs.existsSync(packageJsonPath)) {
    updatePackageVersion(packageJsonPath, version, config.dryRun);
  } else {
    const reason =
      config.npm?.enabled === false ? 'npm version handling disabled' : 'no package.json found (native-only package)';
    log(`Skipping package.json update for ${name} - ${reason}`, 'debug');
  }
  updateNativeManifests(pkg.dir, version, config, {
    dryRun: config.dryRun,
    repoRoot: ctx.repoRoot,
    recordAs: name,
    ignorePaths: ctx.ignorePaths,
  });
}

function readRepoUrl(pkgDir: string): string | null {
  try {
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      return null;
    }
    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    let url: string | undefined = typeof pkgJson.repository === 'string' ? pkgJson.repository : pkgJson.repository?.url;
    if (!url) {
      return null;
    }
    if (url.startsWith('git+')) {
      url = url.slice(4);
    }
    if (url.endsWith('.git')) {
      url = url.slice(0, -4);
    }
    return url;
  } catch {
    return null;
  }
}

interface PackageEntries {
  entries: ChangelogEntry[];
  revisionRange: string;
  previousVersion: string | null;
  sharedPackageEntries?: ChangelogEntry[];
}

/** A package's changelog entries since its last release and, in async mode, the project-wide entries in its range. */
async function collectEntries(
  ctx: RunContext,
  plan: PackagePlan,
  version: string,
  /** A fixed-group ride-along with no releasable change of its own. */
  isCarry: boolean,
  tagOf: (version: string) => string,
): Promise<PackageEntries> {
  const { config, shared } = ctx;
  const { pkg, current } = plan;
  const name = pkg.packageJson.name;
  let sharedPackageEntries: ChangelogEntry[] | undefined;
  const revisionRange = rangeOf(config, current, version);
  const previousVersion = previousTagOf(current, version, tagOf);

  if (!current.recorded && !config.baseRef && !isCarry) {
    log(
      `${name} has no entry in ${VERSION_RECORD_FILE}, so its changelog lists its whole history. Add one with the ` +
        'version and commit of its last release to start it there.',
      'warning',
    );
  }

  const commits =
    revisionRange === plan.revisionRange
      ? await plan.load()
      : await readRange(ctx, name, pkg.dir, revisionRange, plan.commitScope);
  let entries = changelogEntriesOf(commits.commits);

  if (shared) {
    const sharedRevisionRange = await sharedRange(ctx, revisionRange);
    const repoLevelEntries = await extractRepoLevelChangelogEntries(
      pkg.dir,
      sharedRevisionRange,
      config.preset,
      shared.packageOwnedDirs,
      shared.sharedPackageDirs,
      { skip: await ctx.recordCommits(), onSkipped: (hashes) => warnRecordEdits(ctx, hashes) },
    );
    // Emitted once on VersionOutput rather than duplicated into every package changelog.
    for (const entry of repoLevelEntries) {
      shared.entries.set(`${entry.type}${entry.breaking ? '!' : ''}:${entry.description}`, entry);
    }

    // The package's own range, so a shared-package change its previous release listed doesn't come back. A shared
    // package's own dirs are left out too: its changelog already lists those commits.
    if (shared.sharedPackageDirs.length > 0) {
      const ownDirs = resolveCommitScope(pkg.dir, config, {
        repoRoot: ctx.repoRoot,
        releasableDirs: [],
      }).scope.filter((dir) => dir !== shared.workspaceRoot);
      const packageEntries = await extractRepoLevelChangelogEntries(
        pkg.dir,
        // A package without an entry reads its whole history, so it takes the project-wide floor.
        revisionRange === 'HEAD' ? sharedRevisionRange : revisionRange,
        config.preset,
        [...shared.packageOwnedDirs, ...ownDirs],
        shared.sharedPackageDirs,
        { skip: await ctx.recordCommits() },
      );
      sharedPackageEntries = packageEntries.filter((e) => e.sharedPackage);
    }
  }
  if (entries.length === 0) {
    entries = [{ type: 'changed', description: `Update version to ${version}`, synthetic: true }];
  }
  return { entries, revisionRange, previousVersion, ...(sharedPackageEntries ? { sharedPackageEntries } : {}) };
}

function tagFor(ctx: RunContext, name: string, packageSpecificTags: boolean): (version: string) => string {
  return (version) => formatTag(version, ctx.formattedPrefix, name, ctx.config.tagTemplate, packageSpecificTags);
}

function recordRelease(
  ctx: RunContext,
  plan: PackagePlan,
  version: string,
  tagOf: (version: string) => string,
  /** Collected before any write, as reading the range can fail. */
  { entries, revisionRange, previousVersion, sharedPackageEntries }: PackageEntries,
): string {
  const { config, formattedPrefix } = ctx;
  const name = plan.pkg.packageJson.name;
  const tag = tagOf(version);
  addTag(tag);
  setPackageUpdateTag(name, tag);
  const { action, reason } = resolveVersionAction({ current: plan.current, nextVersion: version });
  setPackageUpdateAction(name, action, reason);

  addChangelogData({
    packageName: name,
    version,
    previousVersion,
    revisionRange,
    repoUrl: readRepoUrl(plan.pkg.dir),
    entries,
    tag,
    ...(sharedPackageEntries ? { sharedPackageEntries } : {}),
  });
  setPackageUpdatePreviousVersion(name, previousVersion);
  if (config.baselineTagTemplate) {
    addBaselineTag(formatTag(version, formattedPrefix, name, config.baselineTagTemplate, false));
  }
  return tag;
}

/** Releases a package outside any group, at its own next version. */
async function releasePackage(ctx: RunContext, pkg: Package): Promise<ReleasedPackage | undefined> {
  const { config } = ctx;
  const name = pkg.packageJson.name;
  const plan = await planPackage(ctx, pkg, ctx.record.current(pkg, config));
  if (!plan.changed) {
    return undefined;
  }
  // Before any write for this package, so a release never bumps package.json and then fails on a native manifest.
  if (plan.pathsError) {
    throw plan.pathsError;
  }
  if (!checkManifestToBump(name, pkg.dir, config, { repoRoot: ctx.repoRoot, ignorePaths: ctx.ignorePaths })) {
    return undefined;
  }

  const version = plan.ownNext;
  const tagOf = tagFor(ctx, name, !!config.packageSpecificTags);
  const entries = await collectEntries(ctx, plan, version, false, tagOf);
  bumpManifests(ctx, pkg, version);
  const tag = recordRelease(ctx, plan, version, tagOf, entries);
  log(
    config.dryRun
      ? `[DRY RUN] Would release ${name} at ${version} (tag: ${tag})`
      : `${name} prepared at ${version} (tag: ${tag})`,
    config.dryRun ? 'info' : 'success',
  );
  return { name, version };
}

interface PlannedGroup {
  plans: PackagePlan[];
  computation: GroupComputation;
  currentOf: (pkg: Package) => CurrentVersion;
}

async function planGroup(
  ctx: RunContext,
  group: ResolvedGroup,
  targeted: (pkg: Package) => boolean,
): Promise<PlannedGroup | undefined> {
  const { config, record } = ctx;
  const members = group.members
    .filter(targeted)
    .filter((p) => shouldProcess(p, config))
    // Dropped before planning, so a member with nothing to bump can't set the group's version.
    .filter((p) => hasManifestToBump(p.dir, config, { ignorePaths: true }));
  if (members.length === 0) {
    return undefined;
  }

  const groupCurrent = group.sync === 'independent' ? undefined : await record.groupCurrent(members, config);
  const currentOf = (pkg: Package) => record.current(pkg, config, groupCurrent);
  const plans = await Promise.all(members.map((pkg) => planPackage(ctx, pkg, currentOf(pkg))));
  return { plans, computation: computeGroup(group, plans, config), currentOf };
}

/** The members the current targets make each declared group release, without writing any release output. */
export async function planGroupReleases(
  config: Config,
  packages: PackagesWithRoot,
  record: VersionRecord,
  targets: string[],
): Promise<string[]> {
  const ctx = await createContext(config, packages, record, 'group');
  const resolution = resolveGroups(config, packages.packages);
  const expanded = expandTargetsForAtomicGroups(resolution, targets).targets;
  const targeted = (pkg: Package): boolean =>
    expanded.length === 0 || shouldMatchPackageTargets(pkg.packageJson.name, expanded);
  const releasing: string[] = [];
  for (const group of resolution.groups) {
    const plan = await planGroup(ctx, group, targeted);
    if (plan) {
      releasing.push(...plan.computation.releasing.map((p) => p.pkg.packageJson.name));
    }
  }
  return releasing;
}

/** Releases a declared group's changed members, or every member of a fixed group. */
async function versionGroup(
  ctx: RunContext,
  group: ResolvedGroup,
  targeted: (pkg: Package) => boolean,
): Promise<ReleasedPackage[]> {
  const { config } = ctx;
  const planned = await planGroup(ctx, group, targeted);
  if (!planned) {
    return [];
  }
  const { plans, computation, currentOf } = planned;

  if (!computation.hasChange) {
    log(`Group "${group.name}": no releasable changes, skipping.`, 'info');
    return [];
  }

  // config.skip and the target filter can leave an atomic group partial. Fixed breaks if any member is
  // missing; independent only if a *changed* one is, so excluded members are planned to avoid a false
  // alarm. Linked groups release partially by design.
  if (group.sync !== 'linked') {
    const inRelease = new Set(plans.map((p) => p.pkg.packageJson.name));
    const excludedMembers = group.members.filter((m) => !inRelease.has(m.packageJson.name));
    let droppedNames: string[];
    if (group.sync === 'fixed') {
      droppedNames = excludedMembers.map((m) => m.packageJson.name);
    } else {
      const excludedPlans = await Promise.all(excludedMembers.map((m) => planPackage(ctx, m, currentOf(m))));
      droppedNames = excludedPlans.filter((p) => p.changed).map((p) => p.pkg.packageJson.name);
    }
    if (droppedNames.length > 0) {
      log(
        `Group "${group.name}" (${group.sync}) will release without: ${droppedNames.join(', ')}. ` +
          'They were excluded by config.skip or --target, or have no manifest releasekit can bump, so the ' +
          'group will not ship as a single atomic unit. Include them (remove from config.skip or add via ' +
          '--target) to keep the group atomic.',
        'warning',
      );
    }
  }

  const { groupVersion, releasing } = computation;
  log(
    group.sync === 'independent'
      ? `Group "${group.name}" (independent): releasing ${releasing.length} member(s) on their own version lines.`
      : `Group "${group.name}" (${group.sync}): releasing ${releasing.length} member(s) at ${groupVersion}.`,
    'info',
  );

  const versionOf = (plan: PackagePlan) => (group.sync === 'independent' ? plan.ownNext : groupVersion);
  // Always package-specific so each member's release is individually addressable.
  const tagOfs = releasing.map((plan) => tagFor(ctx, plan.pkg.packageJson.name, true));
  const entries = await Promise.all(
    releasing.map((plan, i) => collectEntries(ctx, plan, versionOf(plan), !plan.changed, tagOfs[i])),
  );
  const released: ReleasedPackage[] = [];
  for (const [i, plan] of releasing.entries()) {
    const name = plan.pkg.packageJson.name;
    const version = versionOf(plan);

    if (group.sync !== 'independent' && semver.valid(plan.baseline) && semver.lt(plan.baseline, version)) {
      const singleMajorBump = semver.inc(plan.baseline, 'major') ?? plan.baseline;
      if (semver.gt(version, singleMajorBump)) {
        log(
          `Group "${group.name}": ${name} adopts group version ${version} (was ${plan.baseline}). ` +
            'This skips intermediate versions with no semver event behind the jump — time group ' +
            'migrations to a real breaking change in the family.',
          'warning',
        );
      } else if (!plan.changed) {
        log(`Group "${group.name}": ${name} rides along to ${version} (was ${plan.baseline}).`, 'info');
      }
    }

    bumpManifests(ctx, plan.pkg, version);
    setPackageUpdateGroup(name, group.name);
    const tag = recordRelease(ctx, plan, version, tagOfs[i], entries[i]);
    released.push({ name, version });
    log(
      config.dryRun
        ? `[DRY RUN] Group "${group.name}": would release ${name} at ${version} (tag: ${tag})`
        : `Group "${group.name}": ${name} prepared at ${version} (tag: ${tag})`,
      config.dryRun ? 'info' : 'success',
    );
  }
  return released;
}

/**
 * Releases every package at one version computed from commits anywhere in the repo, bumping the root manifests too.
 * Without `packageSpecificTags` the release has one tag and one changelog, named after `mainPackage`.
 */
async function releaseSyncGroup(
  ctx: RunContext,
  packages: PackagesWithRoot,
  candidates: Package[],
): Promise<{ released: ReleasedPackage[]; version: string } | undefined> {
  const { config, formattedPrefix, repoRoot } = ctx;
  const { tagTemplate, prereleaseIdentifier, dryRun, mainPackage } = config;

  // `paths` entries are confined to the workspace, so nothing a synced package versions lives outside it.
  const commitScope = [repoRoot];

  // mainPkgPath/Name name the changelog and baseline tag and locate the repo URL; versionSourcePath/Name
  // name a root-only release's package-specific tag.
  let mainPkgPath = packages.root;
  let mainPkgName: string | undefined;
  let versionSourcePath = mainPkgPath;
  let versionSourceName: string | undefined;

  if (mainPackage) {
    const mainPkg = packages.packages.find((p) => p.packageJson.name === mainPackage);
    if (mainPkg) {
      mainPkgPath = mainPkg.dir;
      mainPkgName = mainPkg.packageJson.name;
      versionSourcePath = mainPkgPath;
      versionSourceName = mainPkgName;
      log(`Using ${mainPkgName} as the primary package for the changelog`, 'info');
    } else {
      log(`Main package '${mainPackage}' not found. Using the root package for the changelog.`, 'warning');
    }
  } else if (packages.packages.length > 0) {
    versionSourcePath = packages.packages[0].dir;
    versionSourceName = packages.packages[0].packageJson.name;
  }

  if (!mainPkgPath) {
    mainPkgPath = process.cwd();
    log(`No valid package path found, using current working directory: ${mainPkgPath}`, 'warning');
  }

  const current = await ctx.record.groupCurrent(packages.packages, config);
  const revisionRange = rangeOf(config, current);
  const load = once(() => readRange(ctx, mainPkgName, repoRoot, revisionRange, commitScope));
  const nextVersion = await calculateVersion(config, {
    versionPrefix: formattedPrefix,
    prereleaseIdentifier,
    path: versionSourcePath,
    name: versionSourceName,
    type: config.type,
    current,
    commits: load,
  });

  if (!nextVersion) {
    log(mainPkgName ? `No version change needed for ${mainPkgName}` : 'No version change needed', 'info');
    return undefined;
  }

  // Before any write, as reading the range can fail.
  const changelogRange = rangeOf(config, current, nextVersion);
  const changelogCommits =
    changelogRange === revisionRange
      ? await load()
      : await readRange(ctx, mainPkgName, repoRoot, changelogRange, commitScope);
  let changelogEntries = changelogEntriesOf(changelogCommits.commits);
  if (changelogEntries.length === 0) {
    changelogEntries = [{ type: 'changed', description: `Update version to ${nextVersion}`, synthetic: true }];
  }

  const updatedPackages: string[] = [];
  const processedPaths = new Set<string>();

  const rootPackage = packages.packages.find((p) => path.resolve(p.dir) === path.resolve(repoRoot));
  // A root that is a package this run leaves out (version.packages, --target, --exclude) isn't released.
  const rootLeftOut = !rootPackage && candidates.some((p) => path.resolve(p.dir) === path.resolve(repoRoot));
  if (rootLeftOut) {
    log('Not bumping the root manifests: the root package is left out of this release', 'info');
    processedPaths.add(path.join(repoRoot, 'package.json'));
  } else {
    const rootPkgPath = path.join(repoRoot, 'package.json');
    try {
      if (config.npm?.enabled !== false && fs.existsSync(rootPkgPath)) {
        // Flag as root so consumers (preview, standing PR) exclude it from package counts - it isn't publishable.
        updatePackageVersion(rootPkgPath, nextVersion, dryRun, { isRoot: true });
        updatedPackages.push('root');
      }
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      log(`Failed to update root package.json: ${errMessage}`, 'error');
    }
    // Record even when npm is disabled so the loop skips it in a single-package repo (where
    // packages.root === packages[0].dir) - otherwise its native manifests are versioned twice.
    processedPaths.add(rootPkgPath);

    // In a single-package repo the root is the package, so its manifests take the name discovery knows it by.
    const rootNativeFiles = updateNativeManifests(repoRoot, nextVersion, config, {
      dryRun,
      repoRoot,
      // A root that is itself a discovered package releases like any other, so only a non-package root is flagged.
      isRoot: !rootPackage,
      recordAs: rootPackage?.packageJson.name,
    });
    // Track a native-only root bump: the loop skips this path in a single-package repo, so the early
    // return below would otherwise abandon the written file.
    if (rootNativeFiles.length > 0 && !updatedPackages.includes('root')) {
      updatedPackages.push('root');
    }
  }

  for (const pkg of packages.packages) {
    if (!shouldProcess(pkg, config)) {
      continue;
    }

    const packageJsonPath = path.join(pkg.dir, 'package.json');

    if (processedPaths.has(packageJsonPath) || !hasManifestToBump(pkg.dir, config, { repoRoot })) {
      continue;
    }

    const npmBumped = config.npm?.enabled !== false && fs.existsSync(packageJsonPath);
    if (npmBumped) {
      updatePackageVersion(packageJsonPath, nextVersion, dryRun);
      updatedPackages.push(pkg.packageJson.name);
      processedPaths.add(packageJsonPath);
    } else {
      const reason =
        config.npm?.enabled === false ? 'npm version handling disabled' : 'no package.json found (native-only package)';
      log(`Skipping package.json update for ${pkg.packageJson.name} - ${reason}`, 'debug');
    }

    const nativeFiles = updateNativeManifests(pkg.dir, nextVersion, config, {
      dryRun,
      repoRoot,
      recordAs: pkg.packageJson.name,
    });
    // Track native-only updates, or the early return below abandons the written manifests.
    if (!npmBumped && nativeFiles.length > 0) {
      updatedPackages.push(pkg.packageJson.name);
    }
  }

  if (updatedPackages.length === 0) {
    log('No packages were updated', 'warning');
    return undefined;
  }
  log(`Updated ${updatedPackages.length} package(s) to version ${nextVersion}`, 'success');

  const workspaceNames = updatedPackages.filter((n) => n !== 'root');
  const repoUrl = readRepoUrl(mainPkgPath) ?? (versionSourcePath ? readRepoUrl(versionSourcePath) : null);

  // One entry per workspace package in per-package tag mode, so notes can write each package's
  // CHANGELOG.md and publish can match tags to the right release notes.
  const perPackage = config.packageSpecificTags && workspaceNames.length > 0;
  const previousVersion = previousTagOf(current, nextVersion, (version) =>
    formatTag(
      version,
      formattedPrefix,
      config.packageSpecificTags ? versionSourceName : null,
      tagTemplate,
      !!perPackage,
    ),
  );
  // A root-only release (a single-package repo) names its package-specific tag after the version source.
  const tags = perPackage
    ? workspaceNames.map((pkgName) => formatTag(nextVersion, formattedPrefix, pkgName, tagTemplate, true))
    : [
        formatTag(
          nextVersion,
          formattedPrefix,
          config.packageSpecificTags ? versionSourceName : null,
          tagTemplate,
          false,
        ),
      ];
  const changelogNames = perPackage ? workspaceNames : [mainPkgName || 'monorepo'];
  for (const [i, packageName] of changelogNames.entries()) {
    addChangelogData({
      packageName,
      version: nextVersion,
      previousVersion,
      revisionRange: changelogRange,
      repoUrl,
      entries: changelogEntries,
      tag: tags[i],
    });
  }

  for (const tag of tags) {
    addTag(tag);
  }
  const baselineTag = config.baselineTagTemplate
    ? formatTag(nextVersion, formattedPrefix, mainPkgName, config.baselineTagTemplate, false)
    : undefined;
  if (baselineTag) {
    addBaselineTag(baselineTag);
  }
  // Link per-package tags back to their update records so the publish pipeline
  // can push each tag immediately after that package publishes.
  if (perPackage) {
    for (const [i, pkgName] of workspaceNames.entries()) {
      setPackageUpdateTag(pkgName, tags[i]);
    }
  }
  const { action, reason } = resolveVersionAction({ current, nextVersion });
  setAllPackageUpdateActions(action, reason);
  setAllPackageUpdatePreviousVersions(previousVersion);

  const allTags = baselineTag ? [...tags, baselineTag] : tags;
  log(
    dryRun
      ? `Would create tags: ${allTags.join(', ')}`
      : `Version ${nextVersion} prepared (tags: ${allTags.join(', ')})`,
    dryRun ? 'info' : 'success',
  );
  return { released: workspaceNames.map((name) => ({ name, version: nextVersion })), version: nextVersion };
}
