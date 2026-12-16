import fs from 'node:fs';
import path from 'node:path';
import type { Package } from '@manypkg/get-packages';
import { compareVersions, isBareVersion, isPrerelease, normalizeVersion, shouldProcessPackage } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { loadConfig } from '../../config.js';
import { isGroupMode } from '../../core/groupResolution.js';
import { discoverWorkspace } from '../../core/workspace.js';
import type { Config } from '../../types.js';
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
import { detectShapes, searchShapes, type TagShape, templateShape } from './presets.js';

export interface InitRecordOptions {
  cwd?: string;
  /** `tagTemplate`'s syntax; overrides detection. */
  tagTemplate?: string;
}

export interface InitRecordResult {
  /** The tool or template the tags were read with, none where no shape matched the repo's tags. */
  source?: string;
  written: Array<{ name: string; version: string; tag: string }>;
  skipped: Array<{ name: string; reason: string }>;
}

interface Release {
  version: string;
  tag: string;
}

type Found = { entry: VersionRecordEntry; tag: string } | { reason: string };

const RELEASE_PLEASE_MANIFEST = '.release-please-manifest.json';

const READ_BATCH = 16;

/** `0.0.0`, or a `0.0.0-` prerelease such as semantic-release's `0.0.0-development`. */
function isPlaceholder(version: string): boolean {
  return version === '0.0.0' || version.startsWith('0.0.0-');
}

function sameVersion(a: string, b: string): boolean {
  return (normalizeVersion(a) ?? a) === (normalizeVersion(b) ?? b);
}

/** The versions in the tags that fill one of `templates`, highest first. */
function releasesOf(tags: string[], templates: string[]): Release[] {
  const releases: Release[] = [];
  for (const template of templates) {
    const [before, after] = template.split(`\${version}`);
    for (const tag of tags) {
      if (tag.length > before.length + after.length && tag.startsWith(before) && tag.endsWith(after)) {
        const version = tag.slice(before.length, tag.length - after.length);
        if (isBareVersion(version)) {
          releases.push({ version, tag });
        }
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
    return packages.some((pkg) => {
      const tags = shape.tags(pkg);
      return 'templates' in tags && releasesOf(this.tags, tags.templates).length > 0;
    });
  }

  /** `manifest` is the package's manifest version, which picks its release from a shared shape's tags. */
  async find(shape: TagShape, pkg: Package, manifest: string | undefined): Promise<Found> {
    const name = pkg.packageJson.name;
    const tags = shape.tags(pkg);
    if ('reason' in tags) {
      return tags;
    }
    const releases = releasesOf(this.tags, tags.templates);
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

/** The shape the repo's tags are read with, `undefined` where nothing matches them. */
async function chooseShape(
  reader: TagReader,
  packages: Package[],
  context: { root: string; config: Config },
  options: InitRecordOptions,
): Promise<TagShape | undefined> {
  if (options.tagTemplate) {
    return templateShape(options.tagTemplate, options.tagTemplate, formatVersionPrefix(context.config.versionPrefix));
  }
  // A tool config that couldn't be read gives a shape only the repo's tags can confirm.
  const { shapes, unusable } = detectShapes(context.root);
  const detected = shapes.filter((shape) => shape.confirmed || reader.matches(shape, packages));
  // A tool config whose tags init can't read matters only where no other config settles them.
  if (detected.length === 0 && unusable) {
    throw unusable;
  }
  const candidates = detected.length > 0 ? detected : searchShapes().filter((shape) => reader.matches(shape, packages));
  if (candidates.length <= 1) {
    return candidates[0];
  }
  // Tools that read the same tags, such as semantic-release and lerna's fixed mode, don't conflict.
  const results: string[] = [];
  for (const shape of candidates) {
    const found: Found[] = [];
    // Each find can spawn git, so a big monorepo reads in batches.
    for (let i = 0; i < packages.length; i += READ_BATCH) {
      const batch = packages.slice(i, i + READ_BATCH);
      found.push(
        ...(await Promise.all(batch.map((pkg) => reader.find(shape, pkg, manifestVersion(pkg, context.config))))),
      );
    }
    results.push(JSON.stringify(found));
  }
  if (results.every((result) => result === results[0])) {
    return candidates[0];
  }
  const labels = candidates.map((shape) => shape.label).join(', ');
  throw new Error(
    detected.length > 0
      ? `Found the configs of more than one release tool (${labels}), and they read different tags. Remove the one you no longer use, or pass --tag-template.`
      : `The repo's tags have more than one shape (${labels}). Pass --tag-template to choose one.`,
  );
}

function readReleasePleaseManifest(root: string): Record<string, unknown> | undefined {
  const file = path.join(root, RELEASE_PLEASE_MANIFEST);
  if (!fs.existsSync(file)) {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    // release-please can't run from a manifest that doesn't parse, so there's nothing to check the tags against.
    return undefined;
  }
}

/** A package's manifest version, none where it has none or a placeholder. */
function manifestVersion(pkg: Package, config: Config): string | undefined {
  const { version } = getVersionFromManifests(pkg.dir, config);
  return version && !isPlaceholder(version) ? version : undefined;
}

/** Where a package's committed version disagrees with `version`, which file has which version. */
function disagreement(pkg: Package, version: string, config: Config, releasePlease: unknown): string | undefined {
  const checks: Array<[string, unknown]> = [
    ['its manifest', getVersionFromManifests(pkg.dir, config).version],
    [RELEASE_PLEASE_MANIFEST, releasePlease],
  ];
  // Normalizing drops build metadata, so both sides are normalized.
  const tagged = normalizeVersion(version) ?? version;
  for (const [source, committed] of checks) {
    const normalized = typeof committed === 'string' ? (normalizeVersion(committed) ?? committed) : undefined;
    if (normalized !== undefined && !isPlaceholder(normalized) && normalized !== tagged) {
      return `${source} has ${committed}`;
    }
  }
  return undefined;
}

/**
 * Writes `releasekit.versions.json` from the repo's release tags: an entry for each versionable package that has
 * none, from its highest tag reachable from `HEAD`. Existing entries are left alone.
 */
export async function initVersionRecord(options: InitRecordOptions): Promise<InitRecordResult> {
  const config = loadConfig({ cwd: options.cwd });
  const workspace = discoverWorkspace(config, options.cwd);
  const { root } = workspace;
  const record = readVersionRecord(root);
  const packages = workspace.releasable.filter(
    (pkg) =>
      shouldProcessPackage(pkg.packageJson.name, config.skip) &&
      hasManifestToBump(pkg.dir, config, { repoRoot: root, ignorePaths: isGroupMode(config) }),
  );
  const missing = packages.filter((pkg) => !record[versionRecordKey(root, pkg.dir)]);

  const releasePlease = readReleasePleaseManifest(root);
  const reader = await TagReader.open(root);
  const context = { root, config };
  const shape = missing.length > 0 ? await chooseShape(reader, packages, context, options) : undefined;
  const noShape =
    reader.tags.length > 0
      ? "none of the repo's tags has a shape init knows, so pass --tag-template to name it"
      : 'the repo has no release tags';
  const entries: VersionRecordEntries = { ...record };
  const result: InitRecordResult = { source: shape?.label, written: [], skipped: [] };
  for (const pkg of missing) {
    const name = pkg.packageJson.name;
    const found: Found = shape ? await reader.find(shape, pkg, manifestVersion(pkg, config)) : { reason: noShape };
    if ('reason' in found) {
      result.skipped.push({ name, reason: found.reason });
      continue;
    }
    const key = versionRecordKey(root, pkg.dir);
    const conflict = disagreement(pkg, found.entry.version, config, releasePlease?.[key]);
    if (conflict) {
      result.skipped.push({
        name,
        reason: `its latest tag, ${found.tag}, has ${found.entry.version}, but ${conflict}`,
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
  return result;
}
