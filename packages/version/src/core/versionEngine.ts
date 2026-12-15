import { cwd } from 'node:process';
import { inspect } from 'node:util';
import { createGitCli } from '@releasekit/git';
import { clearCargoBumps, syncCargoLockfiles } from '../cargo/cargoLock.js';
import { raiseCargoDependentRequirements } from '../cargo/dependentRequirements.js';
import { recordCommits } from '../changelog/commitParser.js';
import { createVersionError, VersionError, VersionErrorCode } from '../errors/versionError.js';
import { VersionRecord } from '../record/recordFile.js';
import {
  readVersionRecord,
  VERSION_RECORD_FILE,
  type VersionRecordEntries,
  versionRecordKey,
  versionRecordPath,
} from '../record/versionRecord.js';
import type { Config, VersionRunOptions } from '../types.js';
import { resolveCommitScope } from '../utils/commitScope.js';
import {
  clearReleasedVersions,
  getJsonData,
  getReleasedVersions,
  isJsonOutputMode,
  tagPrerequisiteRoles,
} from '../utils/jsonOutput.js';
import { log } from '../utils/logging.js';
import { recordBundledReleases } from './bundling.js';
import { isGroupMode } from './groupResolution.js';
import type { PrerequisiteScope } from './prerequisiteScope.js';
import { selectRelease } from './releaseSelection.js';
import { planGroupReleases, versionPackages } from './versionPackages.js';
import { discoverWorkspace, type PackagesWithRoot, type Workspace, workspaceOf } from './workspace.js';
import { buildWorkspaceGraph } from './workspaceGraph.js';

export class VersionEngine {
  private config: Config;
  private workspace?: Workspace;
  private releaseSet: PackagesWithRoot | null = null;
  private runtimeTargets: string[] = [];
  private includePrerequisites = false;
  private excludePackages: string[] = [];
  private prerequisites?: PrerequisiteScope;

  /** A `workspace` already discovered with this config is used instead of discovering it again. */
  constructor(config: Config, runOptions?: VersionRunOptions, workspace?: Workspace) {
    if (!config) {
      throw createVersionError(VersionErrorCode.CONFIG_REQUIRED);
    }

    // Shallow copy so the caller's config is never mutated.
    const effective: Config = { ...config };

    if (runOptions) {
      if (runOptions.dryRun) {
        effective.dryRun = true;
      }
      if (runOptions.sync) {
        effective.sync = true;
      }
      if (runOptions.bump) {
        effective.type = runOptions.bump;
      }
      if (runOptions.prerelease) {
        effective.prereleaseIdentifier =
          typeof runOptions.prerelease === 'string' ? runOptions.prerelease : effective.prereleaseIdentifier || 'next';
        effective.isPrerelease = true;
      }
      if (runOptions.stable) {
        effective.stableOnly = true;
      }
      // The global `stable` flag graduates everything, so a scope would only narrow it. applyOverrideScope
      // clears stableOnly for packages outside the scope.
      if (!runOptions.stable && runOptions.graduate?.length) {
        effective.stableOnly = true;
        effective.graduateScope = runOptions.graduate;
      }
      // Twin of graduate above; a group's prerelease is also gated on the scope.
      if (!runOptions.prerelease && runOptions.prereleaseScope?.length) {
        effective.isPrerelease = true;
        effective.prereleaseIdentifier = effective.prereleaseIdentifier || 'next';
        effective.prereleaseScope = runOptions.prereleaseScope;
      }
      if (runOptions.allowFirstBump) {
        effective.allowFirstBump = true;
      }
      if (runOptions.targets?.length) {
        this.runtimeTargets = runOptions.targets;
      }
      if (runOptions.baseRef) {
        effective.baseRef = runOptions.baseRef;
      }
      if (runOptions.overrideScope) {
        effective.overrideScope = runOptions.overrideScope;
      }
      if (runOptions.skipReleasedAfter) {
        effective.skipReleasedAfter = runOptions.skipReleasedAfter;
      }
      if (runOptions.includePrerequisites) {
        this.includePrerequisites = true;
      }
      if (runOptions.exclude?.length) {
        this.excludePackages = runOptions.exclude;
      }
    }

    this.config = effective;
    this.workspace = workspace;
  }

  /**
   * Over-inclusive by design (any commit in the package's scope since its entry counts, releasable or not, and a
   * package without an entry counts as changed) - a pulled-in prerequisite with no *releasable* change is still
   * skipped by the per-package bump calc downstream.
   */
  private async detectChangedPackages(workspace: Workspace): Promise<Set<string>> {
    const { candidates: packages, root: repoRoot } = workspace;
    const releasableDirs = workspace.releasable.map((p) => p.dir);
    const ignorePaths = isGroupMode(this.config);
    const why = (error: unknown) => (error instanceof Error ? error.message : String(error));
    let entries: VersionRecordEntries = {};
    try {
      entries = readVersionRecord(repoRoot);
    } catch (error) {
      // The run fails where the record is opened, with its own message.
      log(`Checking for changes without the version record: ${why(error)}`, 'warning');
    }
    const skip = await recordCommits(versionRecordPath(repoRoot), repoRoot).catch((error: unknown) => {
      log(`Checking for changes counting the version record's commits too: ${why(error)}`, 'warning');
      return new Set<string>();
    });
    const git = createGitCli();
    const results = await Promise.all(
      packages.map(async (pkg) => {
        const { scope, pathsError } = resolveCommitScope(pkg.dir, this.config, {
          repoRoot,
          releasableDirs,
          ignorePaths,
        });
        if (pathsError) {
          log(
            `Checking ${pkg.packageJson.name} for changes without a native manifest: ${pathsError.message}`,
            'warning',
          );
        }
        const entry = entries[versionRecordKey(repoRoot, pkg.dir)];
        if (!entry) {
          return pkg.packageJson.name;
        }
        const range = `${entry.at}..HEAD`;
        const changed = await git
          .log({ range, format: '%H', extraArgs: ['--no-merges'], paths: scope, cwd: repoRoot })
          .then(
            (hashes) => hashes.split('\n').some((hash) => hash && !skip.has(hash)),
            (error: unknown) => {
              // Counted as changed, as the detection already errs that way.
              log(`Couldn't check ${pkg.packageJson.name} for changes (${range}): ${why(error)}`, 'warning');
              return true;
            },
          );
        return changed ? pkg.packageJson.name : null;
      }),
    );
    return new Set(results.filter((name): name is string => name !== null));
  }

  /** The packages this run releases: the workspace's releasable packages, narrowed by targets and excludes. */
  public async getWorkspacePackages(workspaceRoot: string = cwd()): Promise<PackagesWithRoot> {
    if (this.releaseSet) {
      return this.releaseSet;
    }
    try {
      this.workspace ??= discoverWorkspace(this.config, workspaceRoot);
      const workspace = this.workspace;
      const changed =
        this.includePrerequisites && this.runtimeTargets.length > 0
          ? await this.detectChangedPackages(workspace)
          : undefined;
      const selection = selectRelease(workspace, this.config, {
        targets: this.runtimeTargets,
        exclude: this.excludePackages,
        ...(changed
          ? {
              prerequisites: {
                graph: buildWorkspaceGraph(workspace.candidates),
                changed: (name: string) => changed.has(name),
              },
            }
          : {}),
      });
      this.runtimeTargets = selection.targets;
      this.prerequisites = selection.prerequisites;
      if (this.prerequisites) {
        this.config.overrideScope = this.prerequisites.overrideScope;
        // Group mode logs from expandGroupPrerequisites.
        if (!isGroupMode(this.config)) {
          logPrerequisiteScope(this.prerequisites, this.runtimeTargets.length);
        }
      }
      this.releaseSet = {
        packages: selection.packages,
        root: workspace.root,
        // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support mixed packages
        tool: 'pnpm' as any,
        rootDir: workspace.root,
      };
      return this.releaseSet;
    } catch (error) {
      if (error instanceof VersionError) {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      log(`Failed to get packages information: ${errorMessage}`, 'error');
      log(inspect(error), 'error');

      throw createVersionError(VersionErrorCode.WORKSPACE_ERROR, errorMessage);
    }
  }

  private async expandGroupPrerequisites(
    packages: PackagesWithRoot,
    record: VersionRecord,
    workspace: Workspace,
  ): Promise<void> {
    if (!this.prerequisites || !isGroupMode(this.config)) {
      return;
    }
    const releaseCount = await this.prerequisites.expandThrough((targets) =>
      planGroupReleases(this.config, packages, record, targets, workspace),
    );
    this.runtimeTargets = this.prerequisites.targets;
    logPrerequisiteScope(this.prerequisites, releaseCount);
  }

  private async openRecord(root: string, at: string, workspace: Workspace): Promise<VersionRecord> {
    if (await createGitCli().isShallow(root)) {
      throw new Error(
        'The version step needs the full history and tags, and this is a shallow clone. Fetch it in full ' +
          '(git fetch --unshallow --tags, or fetch-depth: 0 with actions/checkout).',
      );
    }
    // Opened before the strategy writes anything, so a malformed record fails the run with nothing touched.
    const record = VersionRecord.open(root, at);
    const moved = record.reconcile(workspace.discovered);
    if (moved.length > 0) {
      log(`Moving ${moved.join(', ')} to the new path in ${VERSION_RECORD_FILE}`, 'info');
    }
    await record.assertAncestors();
    // Every package the version step can release, whatever this run targets: private packages and those outside
    // version.packages never release, and sync mode seeds every entry from mainPackage or the first of these.
    const { seeded, unseeded } = await record.seed(workspace.releasable, this.config);
    if (seeded.length > 0) {
      log(`Seeding ${VERSION_RECORD_FILE} from release tags: ${seeded.join(', ')}`, 'debug');
    }
    for (const { name, reason } of unseeded) {
      log(`Not seeding ${name} in ${VERSION_RECORD_FILE} (${reason}), so it starts from its manifest`, 'debug');
    }
    return record;
  }

  public async run(packages: PackagesWithRoot, targets: string[] = []): Promise<void> {
    try {
      const root = packages.root ?? cwd();
      const workspace = this.workspace ?? workspaceOf(packages);
      // A record needs a commit to point at, so a project with no history gets none.
      const at = await createGitCli()
        .headSha(root)
        .catch(() => undefined);
      const record = at ? await this.openRecord(root, at, workspace) : VersionRecord.empty(root);
      await this.expandGroupPrerequisites(packages, record, workspace);
      clearCargoBumps();
      clearReleasedVersions();
      // Callers pass the targets they were given, which the prerequisite expansion has since widened.
      await versionPackages(
        this.config,
        packages,
        record,
        this.prerequisites ? this.runtimeTargets : targets,
        workspace,
      );
      await raiseCargoDependentRequirements(packages.root ?? cwd(), this.config.dryRun ?? false);
      await syncCargoLockfiles(packages.root ?? cwd(), this.config.dryRun ?? false);
      if (this.prerequisites) {
        const { overrideScope, prerequisiteOf } = this.prerequisites;
        if (Object.keys(prerequisiteOf).length > 0) {
          tagPrerequisiteRoles(overrideScope, prerequisiteOf);
        }
      }
      if (isJsonOutputMode()) {
        // Before saving this run's releases, so each primary's previous release is still its entry. Bundled sections
        // only enrich notes, so a failure here mustn't stop the release.
        await recordBundledReleases(getJsonData(), workspace, this.config, record).catch((error: unknown) =>
          log(`Couldn't record bundled releases: ${error instanceof Error ? error.message : String(error)}`, 'warning'),
        );
      }
      record.saveReleases(getReleasedVersions(), packages.packages, this.config.dryRun ?? false);
    } catch (error) {
      if (error instanceof VersionError) {
        log(`Version engine failed: ${error.message} (${error.code || 'UNKNOWN'})`, 'error');
      } else {
        const errorMessage = error instanceof Error ? error.message : String(error);
        log(`Version engine failed: ${errorMessage}`, 'error');

        if (error instanceof Error && error.stack) {
          log('Error stack trace:', 'error');
          log(error.stack, 'error');
        }
      }
      throw error;
    }
  }
}

function logPrerequisiteScope(scope: PrerequisiteScope, releaseCount: number): void {
  log(
    `Prerequisites: releasing ${releaseCount} package(s); override scoped to [${scope.overrideScope.join(', ')}].`,
    'info',
  );
}
