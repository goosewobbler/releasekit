import * as fs from 'node:fs';
import * as path from 'node:path';
import { cwd } from 'node:process';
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
import { isPrivatePackageJson } from '@releasekit/core';
import { minimatch } from 'minimatch';
import * as yaml from 'yaml';
import { createVersionError, VersionErrorCode } from '../errors/versionError.js';
import { isReleasablePubspec } from '../pub/pubHandler.js';
import type { Config } from '../types.js';
import { log } from '../utils/logging.js';

export interface PackagesWithRoot extends Packages {
  root: string;
}

export interface Workspace {
  root: string;
  /** Every package discovery finds, disabled ecosystems included. */
  discovered: Package[];
  /** The enabled ecosystems' packages less the private ones: what a release could include before `version.packages`
   *  and targets narrow it. */
  candidates: Package[];
  /** The candidates `version.packages` matches: every package that can release, whatever a run targets. */
  releasable: Package[];
}

/** A workspace of just these packages, for a run handed its packages without discovering them. */
export function workspaceOf({ root, packages }: PackagesWithRoot): Workspace {
  return { root, discovered: packages, candidates: packages, releasable: packages };
}

/** pnpm globs may start with `./`, and a `!` entry excludes what the others include. */
function matchesWorkspaceGlobs(relativePath: string, globs: string[]): boolean {
  const target = relativePath.replace(/\\/g, '/');
  const matches = (glob: string) => minimatch(target, glob.replace(/^\.\//, ''), { dot: true });
  const included = globs.filter((glob) => !glob.startsWith('!')).some(matches);
  return included && !globs.filter((glob) => glob.startsWith('!')).some((glob) => matches(glob.slice(1)));
}

/** Null when no package.json exists from the project directory upwards. */
function discoverNpmPackages(workspaceRoot: string): PackagesWithRoot | null {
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

function discoverCargoTomlPackages(workspaceRoot: string): PackagesWithRoot {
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
          const matchesMember = workspaceMembers.some((member) => minimatch(normalizedRelative, member, { dot: true }));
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

function readPnpmWorkspaceGlobs(workspaceRoot: string): string[] | null {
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

function discoverPubspecPackages(workspaceRoot: string): PackagesWithRoot {
  const pnpmWorkspaceGlobs = readPnpmWorkspaceGlobs(workspaceRoot);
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

function mergePackageLists(basePackages: PackagesWithRoot, extraPackages: PackagesWithRoot): PackagesWithRoot {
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

function isNativelyPublishable(packageDir: string, config: Config): boolean {
  const cargoPath = path.join(packageDir, 'Cargo.toml');
  if (config.cargo?.enabled !== false && fs.existsSync(cargoPath)) {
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
  if (config.pub?.enabled === false || !fs.existsSync(pubspecPath)) {
    return false;
  }
  try {
    return isReleasablePubspec(pubspecPath);
  } catch {
    return false;
  }
}

/** Throws when the directory holds no package.json, Cargo.toml or pubspec.yaml package. */
export function discoverWorkspace(config: Config, workspaceRoot: string = cwd()): Workspace {
  const discoveredNpm = discoverNpmPackages(workspaceRoot);
  const npmPackages: PackagesWithRoot = discoveredNpm ?? {
    packages: [],
    root: path.resolve(workspaceRoot),
    // biome-ignore lint/suspicious/noExplicitAny: Tool type from @manypkg doesn't support repos without package.json
    tool: 'pnpm' as any,
    rootDir: path.resolve(workspaceRoot),
  };
  const rustPackages = discoverCargoTomlPackages(workspaceRoot);
  const dartPackages = discoverPubspecPackages(workspaceRoot);

  const discovered = mergePackageLists(mergePackageLists(npmPackages, rustPackages), dartPackages).packages;
  if (!discoveredNpm && discovered.length === 0) {
    throw createVersionError(
      VersionErrorCode.PACKAGES_NOT_FOUND,
      `no package.json, Cargo.toml or pubspec.yaml package found in ${workspaceRoot}`,
    );
  }
  const enabled = (packages: PackagesWithRoot, ecosystem: { enabled?: boolean } | undefined) =>
    ecosystem?.enabled === false ? { ...packages, packages: [] } : packages;
  const merged = mergePackageLists(
    mergePackageLists(npmPackages, enabled(rustPackages, config.cargo)),
    enabled(dartPackages, config.pub),
  );
  log(
    `Discovered ${npmPackages.packages.length} NPM, ${rustPackages.packages.length} Rust, and ` +
      `${dartPackages.packages.length} Dart packages (${merged.packages.length} total)`,
    'info',
  );
  const root = merged.root || workspaceRoot;
  const enabledPackages = merged.packages;

  // npm refuses to publish `"private": true` packages. Exemptions:
  //  - a private package listed in version.packages by its EXACT name or directory (a broad glob would
  //    silently disable the skip for everything it matches); and
  //  - a hybrid whose native sibling still publishes - npm `private` only suppresses the npm publish.
  const skippedPrivate = new Set<Package>();
  if (!config.includePrivate) {
    const configEntries = config.packages ?? [];
    const listedExactly = (pkg: Package) =>
      configEntries.some((entry) => entry === pkg.packageJson.name || matchesDirectoryExactly(pkg, entry, root));
    for (const pkg of enabledPackages) {
      if (
        isPrivatePackageJson(pkg.packageJson, path.join(pkg.dir, 'package.json')) &&
        !listedExactly(pkg) &&
        !isNativelyPublishable(pkg.dir, config)
      ) {
        log(`Skipping private npm package ${pkg.packageJson.name}: package.json "private": true`, 'debug');
        skippedPrivate.add(pkg);
      }
    }
  }
  const candidates = enabledPackages.filter((pkg) => !skippedPrivate.has(pkg));
  if (skippedPrivate.size > 0) {
    log(`Private filter: ${enabledPackages.length} → ${candidates.length} packages`, 'debug');
  }

  // A nested package outside `version.packages` ships inside its parent. Matched against the enabled packages so the
  // config count is taken before the private filter.
  if (!config.packages?.length) {
    return { root, discovered, candidates, releasable: candidates };
  }
  const matched = filterPackagesByConfig(enabledPackages, config.packages, root);
  log(`Filtered ${enabledPackages.length} workspace packages to ${matched.length} based on packages config`, 'info');
  if (matched.length === 0) {
    log('Warning: No packages matched the specified patterns in config.packages', 'warning');
  }
  const matchedButPrivate = matched.filter((pkg) => skippedPrivate.has(pkg));
  if (matchedButPrivate.length > 0) {
    log(
      `Skipping private packages matched by version.packages: ${matchedButPrivate.map((pkg) => pkg.packageJson.name).join(', ')}. ` +
        'Set version.includePrivate: true, or list each one in version.packages by its exact name or directory path.',
      'info',
    );
  }
  return { root, discovered, candidates, releasable: matched.filter((pkg) => !skippedPrivate.has(pkg)) };
}
