import * as fs from 'node:fs';
import * as path from 'node:path';
import { cwd } from 'node:process';
import { inspect } from 'node:util';
import { getPackagesSync, type Package, type Packages } from '@manypkg/get-packages';
import {
  filterPackagesByConfig,
  isCratePublishable,
  isCrateVersioned,
  isPubspecReleasable,
  matchesDirectoryExactly,
  parseCargoToml,
  parsePubspec,
} from '@releasekit/config';
import { isPrivatePackageJson, shouldMatchPackageTargets, type WorkspaceDependencyGraph } from '@releasekit/core';
import { createGitCli } from '@releasekit/git';
import { minimatch } from 'minimatch';
import * as yaml from 'yaml';
import { clearCargoBumps, syncCargoLockfiles } from '../cargo/cargoLock.js';
import { raiseCargoDependentRequirements } from '../cargo/dependentRequirements.js';
import { recordCommits } from '../changelog/commitParser.js';
import { createVersionError, VersionError, VersionErrorCode } from '../errors/versionError.js';
import { isReleasablePubspec } from '../pub/pubHandler.js';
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
import { resolvePrerequisiteTargets, resolveReleasedPrerequisites } from './prerequisiteScope.js';
import { planGroupReleases, versionPackages } from './versionPackages.js';
import { buildWorkspaceGraph } from './workspaceGraph.js';

export interface PackagesWithRoot extends Packages {
  root: string;
}

/** pnpm globs may start with `./`, and a `!` entry excludes what the others include. */
function matchesWorkspaceGlobs(relativePath: string, globs: string[]): boolean {
  const target = relativePath.replace(/\\/g, '/');
  const matches = (glob: string) => minimatch(target, glob.replace(/^\.\//, ''), { dot: true });
  const included = globs.filter((glob) => !glob.startsWith('!')).some(matches);
  return included && !globs.filter((glob) => glob.startsWith('!')).some((glob) => matches(glob.slice(1)));
}

export class VersionEngine {
  private config: Config;
  private workspaceCache: PackagesWithRoot | null = null;
  private runtimeTargets: string[] = [];
  private includePrerequisites = false;
  private excludePackages: string[] = [];
  private prerequisiteOf: Record<string, string[]> = {};
  private prerequisiteInputs?: { graph: WorkspaceDependencyGraph; changed: Set<string> };
  private targetsExpanded = false;
  /** Every discovered package, for the dependency graph bundling walks. */
  private discoveredPackages: Package[] = [];
  /** The packages a release could include before `version.packages` and targets narrow it. */
  private candidatePackages: Package[] = [];

  constructor(config: Config, runOptions?: VersionRunOptions) {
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
  }

  /** Null when no package.json exists from the project directory upwards. */
  private discoverNpmPackages(workspaceRoot: string): PackagesWithRoot | null {
    try {
      return getPackagesSync(workspaceRoot) as PackagesWithRoot;
    } catch (error) {
      // @manypkg/get-packages doesn't re-export the class from @manypkg/find-root, so match it by name.
      if (!(error instanceof Error) || error.constructor.name !== 'NoPkgJsonFound') {
        throw error;
      }
      log('No package.json found, so no npm packages to discover', 'debug');
      return null;
    }
  }

  private discoverCargoTomlPackages(workspaceRoot: string): PackagesWithRoot {
    let workspaceMembers: string[] | null = null;
    const rootCargoPath = path.join(workspaceRoot, 'Cargo.toml');
    if (fs.existsSync(rootCargoPath)) {
      try {
        const rootCargo = parseCargoToml(rootCargoPath);
        if (Array.isArray(rootCargo.workspace?.members) && rootCargo.workspace.members.length > 0) {
          workspaceMembers = rootCargo.workspace.members;
          log(`Cargo workspace members detected: ${workspaceMembers.join(', ')}`, 'debug');
        }
      } catch (error) {
        log(`Could not parse root Cargo.toml for workspace members: ${error}`, 'debug');
      }
    }

    const cargoTomlPaths: string[] = [];

    const findCargoToml = (dir: string, relativePath: string = '') => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const relPath = path.join(relativePath, entry.name);

          if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git') {
              continue;
            }
            findCargoToml(fullPath, relPath);
          } else if (entry.isFile() && entry.name === 'Cargo.toml') {
            cargoTomlPaths.push(relPath);
          }
        }
      } catch (error) {
        log(`Cannot read directory ${dir}: ${error}`, 'debug');
      }
    };

    findCargoToml(workspaceRoot);

    const rustPackages: Package[] = [];

    for (const cargoPath of cargoTomlPaths) {
      try {
        const fullCargoPath = path.join(workspaceRoot, cargoPath);
        const packageDir = path.dirname(fullCargoPath);

        // package.json directories are discovered by @manypkg.
        if (fs.existsSync(path.join(packageDir, 'package.json'))) {
          continue;
        }

        const cargoData = parseCargoToml(fullCargoPath);

        if (!isCratePublishable(cargoData)) {
          log(`Skipping Rust package at ${packageDir}: publish = false`, 'debug');
          continue;
        }

        const version: unknown = cargoData.package?.version;
        // `version.workspace = true` and `version = { workspace = true }` both parse to this table.
        const inheritsVersion =
          typeof version === 'object' && version !== null && (version as { workspace?: unknown }).workspace === true;
        if (isCrateVersioned(cargoData) && (typeof version === 'string' || inheritsVersion)) {
          const relativePath = path.relative(workspaceRoot, packageDir);
          const pathParts = relativePath.split(path.sep);
          if (pathParts.includes('target') || pathParts.includes('node_modules')) {
            continue;
          }

          // The workspace root (relativePath === '') declares [workspace], so member globs don't apply to it.
          if (workspaceMembers !== null && relativePath !== '') {
            const normalizedRelative = relativePath.replace(/\\/g, '/');
            const matchesMember = workspaceMembers.some((member) =>
              minimatch(normalizedRelative, member, { dot: true }),
            );
            if (!matchesMember) {
              log(
                `Skipping Rust package ${cargoData.package.name} at ${relativePath}: not in workspace members`,
                'debug',
              );
              continue;
            }
          }

          if (typeof version !== 'string') {
            // No warning for a root crate: the sync root pass still writes its version.
            if (relativePath !== '') {
              log(
                `${cargoData.package.name} at ${relativePath} isn't released as its own package: ReleaseKit doesn't ` +
                  'support workspace-inherited versions yet. Give it a literal version to release it.',
                'warning',
              );
            }
            continue;
          }

          rustPackages.push({
            packageJson: {
              name: cargoData.package.name,
              version,
            },
            dir: packageDir,
            relativeDir: relativePath,
          });
          log(`Discovered Rust package: ${cargoData.package.name} at ${packageDir}`, 'debug');
        }
      } catch (error) {
        log(`Failed to parse Cargo.toml at ${cargoPath}: ${error}`, 'warning');
      }
    }

    return {
      packages: rustPackages,
      root: workspaceRoot,
      // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support cargo-only packages
      tool: 'pnpm' as any,
      rootDir: workspaceRoot,
    };
  }

  private readPnpmWorkspaceGlobs(workspaceRoot: string): string[] | null {
    const pnpmWorkspacePath = path.join(workspaceRoot, 'pnpm-workspace.yaml');
    if (!fs.existsSync(pnpmWorkspacePath)) {
      return null;
    }
    try {
      const pnpmWorkspace = yaml.parse(fs.readFileSync(pnpmWorkspacePath, 'utf-8')) as { packages?: string[] };
      if (Array.isArray(pnpmWorkspace?.packages) && pnpmWorkspace.packages.length > 0) {
        return pnpmWorkspace.packages;
      }
    } catch (error) {
      log(`Could not parse pnpm-workspace.yaml for pub discovery scoping: ${error}`, 'debug');
    }
    return null;
  }

  private discoverPubspecPackages(workspaceRoot: string): PackagesWithRoot {
    const pnpmWorkspaceGlobs = this.readPnpmWorkspaceGlobs(workspaceRoot);
    if (pnpmWorkspaceGlobs) {
      log(`pnpm workspace globs detected for pub discovery scoping: ${pnpmWorkspaceGlobs.join(', ')}`, 'debug');
    }

    const pubspecPaths: string[] = [];

    const findPubspec = (dir: string, relativePath: string = '') => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);
          const relPath = path.join(relativePath, entry.name);

          if (entry.isDirectory()) {
            if (
              entry.name === 'node_modules' ||
              entry.name === 'target' ||
              entry.name === '.git' ||
              entry.name === '.dart_tool' ||
              entry.name === 'build'
            ) {
              continue;
            }
            findPubspec(fullPath, relPath);
          } else if (entry.isFile() && entry.name === 'pubspec.yaml') {
            pubspecPaths.push(relPath);
          }
        }
      } catch (error) {
        log(`Cannot read directory ${dir}: ${error}`, 'debug');
      }
    };

    findPubspec(workspaceRoot);

    const dartPackages: Package[] = [];

    for (const pubspecPath of pubspecPaths) {
      try {
        const fullPubspecPath = path.join(workspaceRoot, pubspecPath);
        const packageDir = path.dirname(fullPubspecPath);

        if (fs.existsSync(path.join(packageDir, 'package.json'))) {
          continue;
        }

        const pubData = parsePubspec(fullPubspecPath);

        if (!isPubspecReleasable(pubData)) {
          log(`Skipping ${fullPubspecPath}: not a package releasekit versions`, 'debug');
          continue;
        }

        const relativePath = path.relative(workspaceRoot, packageDir);

        if (pnpmWorkspaceGlobs !== null && !matchesWorkspaceGlobs(relativePath, pnpmWorkspaceGlobs)) {
          log(`Skipping Dart package ${pubData.name} at ${relativePath}: not in pnpm workspace globs`, 'debug');
          continue;
        }

        dartPackages.push({
          packageJson: {
            name: pubData.name,
            version: pubData.version,
          },
          dir: packageDir,
          relativeDir: relativePath,
        });
        log(`Discovered Dart package: ${pubData.name} at ${packageDir}`, 'debug');
      } catch (error) {
        log(`Failed to parse pubspec.yaml at ${pubspecPath}: ${error}`, 'warning');
      }
    }

    return {
      packages: dartPackages,
      root: workspaceRoot,
      // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support pub-only packages
      tool: 'pnpm' as any,
      rootDir: workspaceRoot,
    };
  }

  private mergePackageLists(basePackages: PackagesWithRoot, extraPackages: PackagesWithRoot): PackagesWithRoot {
    const mergedPackages = [...basePackages.packages];

    for (const extraPkg of extraPackages.packages) {
      // A hybrid (package.json & native manifest) keeps the base entry, which carries the richer @manypkg data.
      const alreadyDiscovered = mergedPackages.some((pkg) => pkg.dir === extraPkg.dir);

      if (alreadyDiscovered) {
        log(`Hybrid package detected: ${extraPkg.packageJson.name} already discovered via package.json`, 'debug');
      } else {
        mergedPackages.push(extraPkg);
      }
    }

    return {
      packages: mergedPackages,
      root: basePackages.root || extraPackages.root,
      // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support mixed packages
      tool: 'pnpm' as any,
      rootDir: basePackages.root || extraPackages.root,
    };
  }

  /**
   * Over-inclusive by design (any commit in the package's scope since its entry counts, releasable or not, and a
   * package without an entry counts as changed) - a pulled-in prerequisite with no *releasable* change is still
   * skipped by the per-package bump calc downstream.
   */
  private async detectChangedPackages(packages: Package[], repoRoot: string): Promise<Set<string>> {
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
        const { scope, pathsError } = resolveCommitScope(pkg.dir, this.config, { repoRoot, ignorePaths });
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

  private isNativelyPublishable(packageDir: string): boolean {
    const cargoPath = path.join(packageDir, 'Cargo.toml');
    if (this.config.cargo?.enabled !== false && fs.existsSync(cargoPath)) {
      try {
        const cargo = parseCargoToml(cargoPath);
        if (isCrateVersioned(cargo) && isCratePublishable(cargo)) {
          return true;
        }
      } catch {
        // Unparseable: a malformed manifest must never resurrect a private package.
      }
    }
    const pubspecPath = path.join(packageDir, 'pubspec.yaml');
    if (this.config.pub?.enabled === false || !fs.existsSync(pubspecPath)) {
      return false;
    }
    try {
      return isReleasablePubspec(pubspecPath);
    } catch {
      return false;
    }
  }

  public async getWorkspacePackages(workspaceRoot: string = cwd()): Promise<PackagesWithRoot> {
    try {
      if (this.workspaceCache) {
        return this.workspaceCache;
      }

      const discoveredNpm = this.discoverNpmPackages(workspaceRoot);
      const npmPackages: PackagesWithRoot = discoveredNpm ?? {
        packages: [],
        root: path.resolve(workspaceRoot),
        // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support repos without package.json
        tool: 'pnpm' as any,
        rootDir: path.resolve(workspaceRoot),
      };

      const rustPackages = this.discoverCargoTomlPackages(workspaceRoot);
      const dartPackages = this.discoverPubspecPackages(workspaceRoot);

      const workspacePackages = this.mergePackageLists(this.mergePackageLists(npmPackages, rustPackages), dartPackages);
      if (!discoveredNpm && workspacePackages.packages.length === 0) {
        throw createVersionError(
          VersionErrorCode.PACKAGES_NOT_FOUND,
          `no package.json, Cargo.toml or pubspec.yaml package found in ${workspaceRoot}`,
        );
      }
      const enabled = (discovered: PackagesWithRoot, ecosystem: { enabled?: boolean } | undefined) =>
        ecosystem?.enabled === false ? { ...discovered, packages: [] } : discovered;
      const mergedPackages = this.mergePackageLists(
        this.mergePackageLists(npmPackages, enabled(rustPackages, this.config.cargo)),
        enabled(dartPackages, this.config.pub),
      );

      const rustCount = rustPackages.packages.length;
      const dartCount = dartPackages.packages.length;
      const npmCount = npmPackages.packages.length;
      log(
        `Discovered ${npmCount} NPM, ${rustCount} Rust, and ${dartCount} Dart packages (${mergedPackages.packages.length} total)`,
        'info',
      );

      if (!mergedPackages.root) {
        log('Root path is undefined in packages result, setting to current working directory', 'warning');
        mergedPackages.root = workspaceRoot;
      }

      // Every discovered package, disabled ecosystems included, so the repo-level changelog classifier can tell
      // "touches a non-releasing package" from "genuinely repo-level" and resolve shared-package globs against every
      // package.
      this.discoveredPackages = workspacePackages.packages;
      this.config.allWorkspacePackages = workspacePackages.packages.map((p) => ({
        name: p.packageJson.name,
        dir: p.dir,
      }));

      const discoveredPackages = mergedPackages.packages;
      const skippedPrivate = new Set<Package>();

      // npm refuses to publish `"private": true` packages. Filtered before prerequisite and group expansion
      // so a private package can't be pulled in transitively. Exemptions:
      //  - a private package listed in version.packages by its EXACT name or directory (a broad glob would
      //    silently disable the skip for everything it matches); and
      //  - a hybrid whose native sibling still publishes - npm `private` only suppresses the npm publish.
      if (!this.config.includePrivate) {
        const configEntries = this.config.packages ?? [];
        const listedExactly = (pkg: Package) =>
          configEntries.some(
            (entry) => entry === pkg.packageJson.name || matchesDirectoryExactly(pkg, entry, mergedPackages.root),
          );
        mergedPackages.packages = mergedPackages.packages.filter((pkg) => {
          if (!isPrivatePackageJson(pkg.packageJson, path.join(pkg.dir, 'package.json'))) {
            return true;
          }
          if (listedExactly(pkg)) {
            return true;
          }
          if (this.isNativelyPublishable(pkg.dir)) {
            return true;
          }
          log(`Skipping private npm package ${pkg.packageJson.name}: package.json "private": true`, 'debug');
          skippedPrivate.add(pkg);
          return false;
        });
        if (skippedPrivate.size > 0) {
          log(`Private filter: ${discoveredPackages.length} → ${mergedPackages.packages.length} packages`, 'debug');
        }
      }
      // A nested package outside `version.packages` ships inside its parent. Targets narrow only this run, so they
      // don't count. Matched against the discovered set so the config count is taken before the private filter.
      const matchedPackages = this.config.packages?.length
        ? filterPackagesByConfig(discoveredPackages, this.config.packages, mergedPackages.root)
        : discoveredPackages;
      const releasable = matchedPackages.filter((pkg) => !skippedPrivate.has(pkg));
      this.candidatePackages = discoveredPackages.filter((pkg) => !skippedPrivate.has(pkg));
      this.config.releasablePackageDirs = releasable.map((p) => p.dir);

      // Runs on the full discovered set, before the target pre-filter below, so prerequisites aren't pruned.
      if (this.includePrerequisites && this.runtimeTargets.length > 0) {
        const graph = buildWorkspaceGraph(mergedPackages.packages);
        const changed = await this.detectChangedPackages(mergedPackages.packages, mergedPackages.root);
        this.prerequisiteInputs = { graph, changed };
        const { targets, overrideScope, prerequisiteOf } = resolvePrerequisiteTargets(
          graph,
          mergedPackages.packages,
          this.config,
          this.runtimeTargets,
          (name) => changed.has(name),
        );
        this.runtimeTargets = targets;
        this.targetsExpanded = true;
        this.config.overrideScope = overrideScope;
        this.prerequisiteOf = prerequisiteOf;
        // Group mode logs once the group plan has added its members' prerequisites.
        if (!isGroupMode(this.config)) {
          this.logPrerequisiteScope(targets.length);
        }
      }

      // Group versioning filters targets itself: it needs full membership to expand a `--target` on part
      // of an atomic group to the whole group. config.packages still applies - it scopes the universe.
      const deferTargetsToGroups = isGroupMode(this.config);

      if (this.config.packages && this.config.packages.length > 0) {
        log(
          `Filtered ${discoveredPackages.length} workspace packages to ${matchedPackages.length} based on packages config`,
          'info',
        );

        if (matchedPackages.length === 0) {
          log('Warning: No packages matched the specified patterns in config.packages', 'warning');
        }

        const matchedButPrivate = matchedPackages.filter((pkg) => skippedPrivate.has(pkg));
        if (matchedButPrivate.length > 0) {
          const names = matchedButPrivate.map((pkg) => pkg.packageJson.name).join(', ');
          log(
            `Skipping private packages matched by version.packages: ${names}. Set version.includePrivate: true, ` +
              'or list each one in version.packages by its exact name or directory path.',
            'info',
          );
        }

        mergedPackages.packages = releasable;
      } else if (this.runtimeTargets.length > 0 && !deferTargetsToGroups) {
        const originalCount = mergedPackages.packages.length;
        mergedPackages.packages = mergedPackages.packages.filter((pkg) =>
          shouldMatchPackageTargets(pkg.packageJson.name, this.runtimeTargets),
        );
        log(
          `Filtered ${originalCount} workspace packages to ${mergedPackages.packages.length} based on runtime targets`,
          'info',
        );
      }

      if (this.runtimeTargets.length > 0 && mergedPackages.packages.length > 0 && !deferTargetsToGroups) {
        const beforeCount = mergedPackages.packages.length;
        mergedPackages.packages = mergedPackages.packages.filter((pkg) =>
          shouldMatchPackageTargets(pkg.packageJson.name, this.runtimeTargets),
        );
        log(`Runtime targets filter: ${beforeCount} → ${mergedPackages.packages.length} packages`, 'info');
      }

      // The targets matched nothing, and the filters above read an empty target list as every package.
      if (this.targetsExpanded && this.runtimeTargets.length === 0) {
        log('Prerequisites: the targets match no package, so nothing is released', 'warning');
        mergedPackages.packages = [];
      }

      // Last, so it overrides every inclusion above (see VersionRunOptions.exclude).
      if (this.excludePackages.length > 0) {
        const excluded = new Set(this.excludePackages);
        const beforeCount = mergedPackages.packages.length;
        mergedPackages.packages = mergedPackages.packages.filter((pkg) => !excluded.has(pkg.packageJson.name));
        log(`Exclude filter: ${beforeCount} → ${mergedPackages.packages.length} packages`, 'info');
      }

      this.workspaceCache = mergedPackages;

      return mergedPackages;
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

  private async expandGroupPrerequisites(packages: PackagesWithRoot, record: VersionRecord): Promise<void> {
    if (!this.prerequisiteInputs || !isGroupMode(this.config)) {
      return;
    }
    const { graph, changed } = this.prerequisiteInputs;
    let releasing: string[] = [];
    while (true) {
      releasing = await planGroupReleases(this.config, packages, record, this.runtimeTargets);
      const resolved = resolveReleasedPrerequisites(
        graph,
        packages.packages,
        this.config,
        this.runtimeTargets,
        releasing,
        this.prerequisiteOf,
        (name) => changed.has(name),
      );
      Object.assign(this.prerequisiteOf, resolved.prerequisiteOf);
      if (resolved.added.length === 0) {
        break;
      }
      this.runtimeTargets.push(...resolved.added);
    }
    this.logPrerequisiteScope(new Set([...this.runtimeTargets, ...releasing]).size);
  }

  private logPrerequisiteScope(releaseCount: number): void {
    log(
      `Prerequisites: releasing ${releaseCount} package(s); ` +
        `override scoped to [${(this.config.overrideScope ?? []).join(', ')}].`,
      'info',
    );
  }

  private async openRecord(root: string, at: string): Promise<VersionRecord> {
    if (await createGitCli().isShallow(root)) {
      throw new Error(
        'The version step needs the full history and tags, and this is a shallow clone. Fetch it in full ' +
          '(git fetch --unshallow --tags, or fetch-depth: 0 with actions/checkout).',
      );
    }
    // Opened before the strategy writes anything, so a malformed record fails the run with nothing touched.
    const record = VersionRecord.open(root, at);
    const moved = record.reconcile(this.discoveredPackages);
    if (moved.length > 0) {
      log(`Moving ${moved.join(', ')} to the new path in ${VERSION_RECORD_FILE}`, 'info');
    }
    await record.assertAncestors();
    // Every package the version step can release, whatever this run targets: private packages and those outside
    // version.packages never release, and sync mode seeds every entry from mainPackage or the first of these.
    const releasable = new Set(this.config.releasablePackageDirs ?? []);
    const { seeded, unseeded } = await record.seed(
      this.discoveredPackages.filter((pkg) => releasable.has(pkg.dir)),
      this.config,
    );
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
      // A record needs a commit to point at, so a project with no history gets none.
      const at = await createGitCli()
        .headSha(root)
        .catch(() => undefined);
      const record = at ? await this.openRecord(root, at) : VersionRecord.empty(root);
      await this.expandGroupPrerequisites(packages, record);
      clearCargoBumps();
      clearReleasedVersions();
      // Callers pass the targets they were given, which the prerequisite expansion has since widened.
      await versionPackages(
        this.config,
        packages,
        record,
        this.targetsExpanded ? this.runtimeTargets : targets,
        this.candidatePackages,
      );
      await raiseCargoDependentRequirements(packages.root ?? cwd(), this.config.dryRun ?? false);
      await syncCargoLockfiles(packages.root ?? cwd(), this.config.dryRun ?? false);
      if (Object.keys(this.prerequisiteOf).length > 0) {
        tagPrerequisiteRoles(this.config.overrideScope ?? [], this.prerequisiteOf);
      }
      if (isJsonOutputMode()) {
        // Before saving this run's releases, so each primary's previous release is still its entry. Bundled sections
        // only enrich notes, so a failure here mustn't stop the release.
        await recordBundledReleases(
          getJsonData(),
          this.discoveredPackages,
          this.config,
          packages.root ?? cwd(),
          record,
        ).catch((error: unknown) =>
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
