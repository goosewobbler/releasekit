import fs from 'node:fs';
import type { Package } from '@manypkg/get-packages';
import { compareVersions, isBareVersion, isPrerelease, normalizeVersion, shouldProcessPackage } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { loadConfig } from '../../config.js';
import { isGroupMode } from '../../core/groupResolution.js';
import { discoverWorkspace } from '../../core/workspace.js';
import { type Config, toVersionConfig } from '../../types.js';
import { formatVersionPrefix } from '../../utils/formatting.js';
import { getVersionFromManifests } from '../../utils/manifestHelpers.js';
import { hasManifestToBump } from '../../utils/manifestUpdates.js';
import {
  readVersionRecord,
  serializeVersionRecord,
  type VersionRecordEntries,
  type VersionRecordEntry,
  versionRecordKey,
  versionRecordPath,
} from '../versionRecord.js';
import { searchShapes, type TagShape, templateShape } from './presets.js';
import { adoptSettings, type InitSettings } from './settings.js';

export interface InitRecordOptions {
  cwd?: string;
  /** In `tagTemplate`'s syntax; overrides the tag search. */
  tagTemplate?: string;
  /**
   * Read the project's config and write entries for the packages it versions, as when init keeps it. Otherwise read
   * ReleaseKit's defaults, which the config init writes starts from, and also write entries for the private packages
   * the tags show were released.
   */
  followConfig?: boolean;
}

export interface InitRecordResult extends InitSettings {
  /** The template the tags were read with. */
  source?: string;
  written: Array<{ name: string; version: string; tag: string }>;
  skipped: Array<{ name: string; reason: string }>;
}

interface Release {
  version: string;
  tag: string;
}

type Found = { entry: VersionRecordEntry; tag: string } | { reason: string };

const READ_BATCH = 16;

/** A version that marks no release, such as semantic-release's `0.0.0-development`. */
function isPlaceholder(version: string): boolean {
  return version === '0.0.0' || version.startsWith('0.0.0-');
}

function sameVersion(a: string, b: string): boolean {
  return (normalizeVersion(a) ?? a) === (normalizeVersion(b) ?? b);
}

/** The versions in the tags that fill `template`, highest first. */
function releasesOf(tags: string[], template: string): Release[] {
  const releases: Release[] = [];
  const [before, after] = template.split(`\${version}`);
  for (const tag of tags) {
    if (tag.length > before.length + after.length && tag.startsWith(before) && tag.endsWith(after)) {
      const version = tag.slice(before.length, tag.length - after.length);
      if (isBareVersion(version)) {
        releases.push({ version, tag });
      }
    }
  }
  return releases.sort((a, b) => compareVersions(b.version, a.version));
}

class TagReader {
  private readonly commits = new Map<string, Promise<string>>();

  constructor(
    private readonly root: string,
    readonly tags: string[],
    private readonly git: Git,
  ) {}

  static async open(root: string, git: Git = createGitCli()): Promise<TagReader> {
    if (await git.isShallow(root)) {
      throw new Error(
        'init reads the release tags from the full history, and this is a shallow clone. Fetch it in full ' +
          '(git fetch --unshallow --tags) and run init again.',
      );
    }
    const hasHead = await git.refExists('HEAD', root);
    return new TagReader(root, hasHead ? await git.listTags({ merged: 'HEAD', cwd: root }) : [], git);
  }

  commit(tag: string): Promise<string> {
    let commit = this.commits.get(tag);
    if (!commit) {
      commit = this.git
        .log({ range: `refs/tags/${tag}`, format: '%H', extraArgs: ['-1'], cwd: this.root })
        .then((out) => out.trim());
      this.commits.set(tag, commit);
    }
    return commit;
  }

  matches(shape: TagShape, packages: Package[]): boolean {
    return packages.some((pkg) => releasesOf(this.tags, shape.template(pkg)).length > 0);
  }

  /** Up to two of the packages' latest tags in `shape`. */
  sample(shape: TagShape, packages: Package[]): string[] {
    const tags = packages.flatMap((pkg) => releasesOf(this.tags, shape.template(pkg)).slice(0, 1));
    return [...new Set(tags.map((release) => release.tag))].slice(0, 2);
  }

  /** With a shared shape, `manifest` picks the package's release, since a release may not have bumped every package. */
  async find(shape: TagShape, pkg: Package, manifest: string | undefined): Promise<Found> {
    const name = pkg.packageJson.name;
    const releases = releasesOf(this.tags, shape.template(pkg));
    const own = shape.shared && manifest ? releases.findIndex((release) => sameVersion(release.version, manifest)) : -1;
    const index = Math.max(own, 0);
    const latest = releases[index];
    if (!latest) {
      return { reason: 'it has no release tag reachable from HEAD' };
    }
    const entry: VersionRecordEntry = { name, version: latest.version, at: await this.commit(latest.tag) };
    const stable = isPrerelease(latest.version)
      ? releases.slice(index + 1).find((release) => !isPrerelease(release.version))
      : undefined;
    if (stable) {
      entry.lastStable = { version: stable.version, at: await this.commit(stable.tag) };
    }
    return { entry, tag: latest.tag };
  }
}

class ShapeConflict extends Error {
  constructor(readonly labels: string) {
    super(`The repo's tags have more than one shape (${labels}). Pass --tag-template to choose one.`);
  }
}

/** The shape the repo's tags are read with, `undefined` where nothing matches them. */
async function chooseShape(
  reader: TagReader,
  packages: Package[],
  config: Config,
  tagTemplate: string | undefined,
  ownVersion: (pkg: Package) => string | undefined,
): Promise<TagShape | undefined> {
  if (tagTemplate) {
    return templateShape(tagTemplate, formatVersionPrefix(config.versionPrefix));
  }
  const candidates = searchShapes().filter((shape) => reader.matches(shape, packages));
  if (candidates.length <= 1) {
    return candidates[0];
  }
  // Shapes that give the same entries don't conflict, though their tags differ.
  const results: string[] = [];
  for (const shape of candidates) {
    const found: Found[] = [];
    // Each find can spawn git, so a big monorepo reads in batches.
    for (let i = 0; i < packages.length; i += READ_BATCH) {
      const batch = packages.slice(i, i + READ_BATCH);
      found.push(...(await Promise.all(batch.map((pkg) => reader.find(shape, pkg, ownVersion(pkg))))));
    }
    results.push(JSON.stringify(found.map((result) => ('reason' in result ? result : result.entry))));
  }
  if (results.every((result) => result === results[0])) {
    return candidates[0];
  }
  const labels = candidates.map((shape) => shape.label).join(', ');
  throw new ShapeConflict(labels);
}

/** A package's manifest version, unless it's missing or a placeholder. */
function manifestVersion(pkg: Package, config: Config): string | undefined {
  const { version } = getVersionFromManifests(pkg.dir, config);
  return version && !isPlaceholder(version) ? version : undefined;
}

/** The package's manifest version where it disagrees with `version`. */
function disagreement(pkg: Package, version: string, config: Config): string | undefined {
  const committed = getVersionFromManifests(pkg.dir, config).version;
  if (!committed) {
    return undefined;
  }
  // normalizeVersion drops build metadata, so it applies to both sides.
  const normalized = normalizeVersion(committed) ?? committed;
  return !isPlaceholder(normalized) && normalized !== (normalizeVersion(version) ?? version) ? committed : undefined;
}

/** The versionable packages only `includePrivate` brings in. */
function privatePackages(config: Config, cwd: string | undefined, releasable: Package[]): Package[] {
  const all = discoverWorkspace({ ...config, includePrivate: true }, cwd).releasable;
  const without = config.includePrivate
    ? discoverWorkspace({ ...config, includePrivate: false }, cwd).releasable
    : releasable;
  const dirs = new Set(without.map((pkg) => pkg.dir));
  return all.filter((pkg) => !dirs.has(pkg.dir));
}

/**
 * Writes `releasekit.versions.json` from the repo's release tags, adding an entry for each versionable package that
 * has none, from its highest tag reachable from `HEAD`, and works out the settings that continue those releases.
 */
export async function initVersionRecord(options: InitRecordOptions): Promise<InitRecordResult> {
  const config = options.followConfig ? loadConfig({ cwd: options.cwd }) : toVersionConfig();
  const workspace = discoverWorkspace(config, options.cwd);
  const { root } = workspace;
  const record = readVersionRecord(root);
  const versionable = (pkg: Package) =>
    shouldProcessPackage(pkg.packageJson.name, config.skip) &&
    hasManifestToBump(pkg.dir, config, { repoRoot: root, ignorePaths: isGroupMode(config) });
  const packages = workspace.releasable.filter(versionable);
  const missing = packages.filter((pkg) => !record[versionRecordKey(root, pkg.dir)]);

  // A lone package's manifest is often stale, as semantic-release leaves it, so it doesn't pick an older tag.
  const ownVersion = (pkg: Package) => (packages.length > 1 ? manifestVersion(pkg, config) : undefined);
  const reader = await TagReader.open(root);
  // Only the packages init writes choose the shape, so recorded ones whose tags changed shape don't stop a re-run.
  let shape =
    missing.length > 0 || options.tagTemplate
      ? await chooseShape(reader, missing, config, options.tagTemplate, ownVersion)
      : undefined;
  let privates: Package[] | undefined;
  const privateOnes = () => {
    privates ??= privatePackages(config, options.cwd, workspace.releasable).filter(versionable);
    return privates;
  };
  // The settings need a shape even where the packages init writes have no tags, and where only private packages have
  // them. No entry is read with it, so recorded packages whose tags changed shape don't stop init.
  let conflict: string | undefined;
  if (!shape) {
    try {
      shape = await chooseShape(reader, packages, config, undefined, ownVersion);
      shape ??= await chooseShape(reader, privateOnes(), config, undefined, ownVersion);
    } catch (err) {
      if (!(err instanceof ShapeConflict)) {
        throw err;
      }
      // A kept config may have started a new series on purpose.
      if (!options.followConfig) {
        conflict = `the repo's tags have more than one shape (${err.labels}), so pass --tag-template to keep one`;
      }
    }
  }

  // A repo-wide shape tags every package alike, so it shows private packages were released only where no other
  // package could have been.
  let privateTags: string[] = [];
  let untaggedPrivate: string[] = [];
  if (shape && (!shape.shared || packages.length === 0)) {
    const tagged = privateOnes().filter((pkg) => reader.matches(shape, [pkg]));
    privateTags = reader.sample(shape, tagged);
    untaggedPrivate = privateOnes()
      .filter((pkg) => !tagged.includes(pkg))
      .map((pkg) => pkg.packageJson.name);
    if (!options.followConfig) {
      packages.push(...tagged);
      missing.push(...tagged.filter((pkg) => !record[versionRecordKey(root, pkg.dir)]));
    }
  }
  let noShape = 'the repo has no release tags';
  if (reader.tags.length > 0) {
    noShape = searchShapes().some((known) => reader.matches(known, packages))
      ? 'it has no release tag reachable from HEAD'
      : `none of the repo's tags, such as ${reader.tags.slice(0, 3).join(', ')}, has a shape init knows, so pass --tag-template to name it`;
  }
  const entries: VersionRecordEntries = { ...record };
  const result: Pick<InitRecordResult, 'source' | 'written' | 'skipped'> = {
    source: shape?.label,
    written: [],
    skipped: [],
  };
  for (const pkg of missing) {
    const name = pkg.packageJson.name;
    const found: Found = shape ? await reader.find(shape, pkg, ownVersion(pkg)) : { reason: noShape };
    if ('reason' in found) {
      result.skipped.push({ name, reason: found.reason });
      continue;
    }
    const key = versionRecordKey(root, pkg.dir);
    const manifest = disagreement(pkg, found.entry.version, config);
    if (manifest) {
      result.skipped.push({
        name,
        reason: `its latest tag, ${found.tag}, has ${found.entry.version}, but its manifest has ${manifest}`,
      });
      continue;
    }
    entries[key] = found.entry;
    result.written.push({ name, version: found.entry.version, tag: found.tag });
  }

  const file = versionRecordPath(root);
  if (result.written.length > 0 || !fs.existsSync(file)) {
    fs.writeFileSync(file, serializeVersionRecord(entries));
  }

  // A package the record skips still has a version, which sync would move.
  const versions = packages.flatMap((pkg) => {
    const version = entries[versionRecordKey(root, pkg.dir)]?.version ?? manifestVersion(pkg, config);
    return version ? [{ name: pkg.packageJson.name, version }] : [];
  });
  const settings: InitSettings =
    shape || missing.length > 0 || !options.followConfig
      ? adoptSettings(
          {
            shape,
            tags: shape ? reader.sample(shape, packages) : [],
            versions,
            privateTags,
            untaggedPrivate,
            conflict,
          },
          config,
        )
      : { settings: [], differences: [], lockstep: false };
  return { ...result, ...settings };
}
