import {
  compareVersions,
  isPrerelease,
  isStableTag,
  isValidVersion,
  normalizeVersion,
  VERSION_PATTERN,
} from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { escapeRegExp, resolveTagTemplate } from '../utils/formatting.js';
import { log } from '../utils/logging.js';

export interface TagSearchOptions {
  versionPrefix?: string;
  tagTemplate?: string;
  packageSpecificTags?: boolean;
}

async function listSemverTags(versionPrefix: string | undefined, git: Git, merged?: string): Promise<string[]> {
  const tags = await git.listTags({ sort: '-creatordate', merged, cwd: process.cwd() });
  return tags.filter((tag) => {
    if (!versionPrefix) {
      return isValidVersion(tag);
    }
    return tag.startsWith(versionPrefix) && isValidVersion(tag.slice(versionPrefix.length));
  });
}

/** Sorted semantically, not chronologically, so a tag created out of order (e.g. v0.7.1 after v0.8.0) can't win. */
export async function getLatestTag(versionPrefix?: string, git: Git = createGitCli()): Promise<string> {
  try {
    const tags = await listSemverTags(versionPrefix, git, 'HEAD');

    if (tags.length === 0) {
      return '';
    }

    const chronologicalLatest = tags[0];

    // normalizeVersion only strips a leading `v`; a multi-segment prefix like `release/v` would make every
    // tag '0.0.0' and the sort a no-op.
    const stripPrefix = (tag: string) =>
      versionPrefix && tag.startsWith(versionPrefix) ? tag.slice(versionPrefix.length) : tag;

    const sortedTags = [...tags].sort((a, b) => {
      const versionA = normalizeVersion(stripPrefix(a)) || '0.0.0';
      const versionB = normalizeVersion(stripPrefix(b)) || '0.0.0';
      return compareVersions(versionB, versionA);
    });

    const semanticLatest = sortedTags[0];

    if (semanticLatest !== chronologicalLatest) {
      log(
        `Tag ordering differs: chronological latest is ${chronologicalLatest}, semantic latest is ${semanticLatest}`,
        'debug',
      );
      log(`Using semantic latest (${semanticLatest}) to handle out-of-order tag creation`, 'info');
    }

    return semanticLatest;
  } catch (error) {
    log(`Failed to get latest tag: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return '';
  }
}

/** Global tags (e.g. `v1.2.0`), most-recently-created first, whether or not they're reachable from HEAD. */
export async function listGlobalTags(versionPrefix?: string, git: Git = createGitCli()): Promise<string[]> {
  let allTags: string[] = [];
  try {
    allTags = await git.listTags({ sort: '-creatordate', cwd: process.cwd() });
  } catch (error) {
    log(`Failed to list global tags: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return [];
  }

  const escapedPrefix = versionPrefix ? escapeRegExp(versionPrefix) : '';
  const pattern = `^${escapedPrefix}(?:${VERSION_PATTERN})$`;
  const regex = new RegExp(pattern);
  return allTags.filter((tag) => regex.test(tag));
}

/**
 * Most-recently-created first, limited to tags reachable from `merged` when given; `[]` when package-specific
 * tags are disabled (callers fall back to the global series).
 */
export async function listPackageTags(
  packageName: string,
  versionPrefix?: string,
  options?: TagSearchOptions,
  git: Git = createGitCli(),
  merged?: string,
): Promise<string[]> {
  const packageSpecificTags = options?.packageSpecificTags ?? false;
  const tagTemplate = resolveTagTemplate(options?.tagTemplate, packageSpecificTags);

  // @releasekit/version -> releasekit-version
  const sanitizedPackageName = packageName.startsWith('@') ? packageName.slice(1).replace(/\//g, '-') : packageName;
  const escapedPackageName = escapeRegExp(sanitizedPackageName);
  const escapedPrefix = versionPrefix ? escapeRegExp(versionPrefix) : '';

  log(
    `Looking for tags for package ${packageName} with prefix ${versionPrefix || 'none'}, packageSpecificTags: ${packageSpecificTags}`,
    'debug',
  );

  if (!packageSpecificTags) {
    log(`Package-specific tags disabled for ${packageName}, falling back to global tags`, 'debug');
    return [];
  }

  // Creation order, not semver order, so a stable patch (v0.2.1) created after a prerelease
  // (v0.3.0-next.4) counts as latest.
  let allTags: string[] = [];
  try {
    allTags = await git.listTags({ sort: '-creatordate', merged, cwd: process.cwd() });
  } catch (err) {
    log(`Error getting tags: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }

  log(`Retrieved ${allTags.length} tags`, 'debug');

  const packageTagPattern = escapeRegExp(tagTemplate)
    .replace(/\\\$\\\{packageName\\\}/g, `(?:${escapedPackageName})`)
    .replace(/\\\$\\\{prefix\\\}/g, `(?:${escapedPrefix})`)
    .replace(/\\\$\\\{version\\\}/g, `(?:${VERSION_PATTERN})`);

  log(`Using package tag pattern: ${packageTagPattern}`, 'debug');

  const packageTagRegex = new RegExp(`^${packageTagPattern}$`);
  const packageTags = allTags.filter((tag) => packageTagRegex.test(tag));

  log(`Found ${packageTags.length} matching tags for ${packageName}`, 'debug');
  if (packageTags.length === 0) {
    if (allTags.length > 0) {
      log(`Available tags: ${allTags.join(', ')}`, 'debug');
    } else {
      log('No tags available in the repository', 'debug');
    }
  }
  return packageTags;
}

export async function getLatestTagForPackage(
  packageName: string,
  versionPrefix?: string,
  options?: TagSearchOptions,
  git: Git = createGitCli(),
): Promise<string> {
  try {
    const packageTags = await listPackageTags(packageName, versionPrefix, options, git, 'HEAD');
    if (packageTags.length > 0) {
      log(`Found ${packageTags.length} package tags using configured pattern`, 'debug');
      log(`Using most recently created tag: ${packageTags[0]}`, 'debug');
      return packageTags[0];
    }
    log('No matching tags found for configured tag pattern', 'debug');
    return '';
  } catch (error) {
    log(
      `Failed to get latest tag for package ${packageName}: ${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
    return '';
  }
}

export async function getLatestStableTagForPackage(
  packageName: string,
  versionPrefix?: string,
  options?: TagSearchOptions,
  git: Git = createGitCli(),
): Promise<string> {
  try {
    const packageTags = await listPackageTags(packageName, versionPrefix, options, git, 'HEAD');
    const stable = packageTags.find((tag) => isStableTag(tag));
    if (stable) {
      log(`Using most recently created stable tag for ${packageName}: ${stable}`, 'debug');
      return stable;
    }
    return '';
  } catch (error) {
    log(
      `Failed to get latest stable tag for package ${packageName}: ${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
    return '';
  }
}

export async function getLatestStableTag(versionPrefix?: string, git: Git = createGitCli()): Promise<string> {
  try {
    const tags = await listSemverTags(versionPrefix, git, 'HEAD');
    const stripPrefix = (tag: string) =>
      versionPrefix && tag.startsWith(versionPrefix) ? tag.slice(versionPrefix.length) : tag;

    const stableTags = tags.filter((tag) => {
      const cleaned = normalizeVersion(stripPrefix(tag));
      return cleaned ? !isPrerelease(cleaned) : false;
    });

    if (stableTags.length === 0) {
      return '';
    }

    const sorted = [...stableTags].sort((a, b) => {
      const va = normalizeVersion(stripPrefix(a)) || '0.0.0';
      const vb = normalizeVersion(stripPrefix(b)) || '0.0.0';
      return compareVersions(vb, va);
    });
    return sorted[0] ?? '';
  } catch (error) {
    log(`Failed to get latest stable tag: ${error instanceof Error ? error.message : String(error)}`, 'error');
    return '';
  }
}

export function inHistory(ref: string, cwd?: string, git: Git = createGitCli()): Promise<boolean> {
  return git.isAncestor(ref, 'HEAD', cwd);
}
