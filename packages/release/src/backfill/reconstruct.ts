import type { Preset } from '@releasekit/config';
import { compareVersions, type VersionPackageChangelog, versionFromTag, versionGt, versionLt } from '@releasekit/core';
import { createGitCli } from '@releasekit/git';
import {
  extractChangelogEntriesFromCommits,
  globalTagPrefix,
  listGlobalTags,
  listPackageTags,
} from '@releasekit/version';

/** `--date=short` because it's universal, unlike `%cs`. */
async function tagDate(tag: string, cwd: string): Promise<string | undefined> {
  try {
    return (
      (await createGitCli().log({ range: tag, format: '%cd', extraArgs: ['-1', '--date=short'], cwd })).trim() ||
      undefined
    );
  } catch {
    return undefined;
  }
}

export interface ReconstructOptions {
  packageName: string;
  pkgPath: string;
  preset: Preset;
  /** Git pathspecs for the package's commits; defaults to `pkgPath`. */
  commitScope?: string[];
  repoUrl?: string | null;
  versionPrefix?: string;
  tagTemplate?: string;
  packageSpecificTags?: boolean;
  /** Inclusive bounds. */
  from?: string;
  to?: string;
}

export interface ReconstructedVersion {
  tag: string;
  date?: string;
  changelog: VersionPackageChangelog;
}

/** Tags are sorted by semver, not creation order, so each pairs with its version predecessor. */
export async function reconstructChangelogs(opts: ReconstructOptions): Promise<ReconstructedVersion[]> {
  // Sync/single repos share one global tag series, for which listPackageTags returns []; the path-scoped extraction
  // still isolates this package's history.
  const tags: string[] = opts.packageSpecificTags
    ? await listPackageTags(opts.packageName, opts.versionPrefix, {
        tagTemplate: opts.tagTemplate,
        packageSpecificTags: true,
      })
    : await listGlobalTags(globalTagPrefix(opts.tagTemplate, opts.versionPrefix));

  const versioned = tags
    .map((tag) => ({ tag, version: versionFromTag(tag) }))
    .filter((t): t is { tag: string; version: string } => t.version !== null)
    .sort((a, b) => compareVersions(a.version, b.version));

  const reconstructed: ReconstructedVersion[] = [];
  for (let i = 0; i < versioned.length; i++) {
    const current = versioned[i];
    if (!current) {
      continue;
    }
    const { tag, version } = current;
    if (opts.from && versionLt(version, opts.from)) {
      continue;
    }
    if (opts.to && versionGt(version, opts.to)) {
      continue;
    }

    const prev = versioned[i - 1];
    const revisionRange = prev ? `${prev.tag}..${tag}` : tag;
    reconstructed.push({
      tag,
      date: await tagDate(tag, opts.pkgPath),
      changelog: {
        packageName: opts.packageName,
        version,
        previousVersion: prev?.version ?? null,
        revisionRange,
        repoUrl: opts.repoUrl ?? null,
        entries: await extractChangelogEntriesFromCommits(opts.pkgPath, revisionRange, opts.preset, opts.commitScope),
      },
    });
  }

  return reconstructed;
}
