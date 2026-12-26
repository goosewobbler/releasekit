import { VERSION_PATTERN } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { escapeRegExp, resolveTagTemplate, substitutePackageName } from '../utils/formatting.js';
import { log } from '../utils/logging.js';

export interface TagSearchOptions {
  versionPrefix?: string;
  tagTemplate?: string;
  packageSpecificTags?: boolean;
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

/** Most-recently-created first; `[]` when package-specific tags are disabled, as callers then read global tags. */
export async function listPackageTags(
  packageName: string,
  versionPrefix?: string,
  options?: TagSearchOptions,
  git: Git = createGitCli(),
): Promise<string[]> {
  const packageSpecificTags = options?.packageSpecificTags ?? false;
  const tagTemplate = resolveTagTemplate(options?.tagTemplate, packageSpecificTags);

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
    allTags = await git.listTags({ sort: '-creatordate', cwd: process.cwd() });
  } catch (err) {
    log(`Error getting tags: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }

  log(`Retrieved ${allTags.length} tags`, 'debug');

  const packageTagPattern = escapeRegExp(substitutePackageName(tagTemplate, packageName))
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

export function inHistory(ref: string, cwd?: string, git: Git = createGitCli()): Promise<boolean> {
  return git.isAncestor(ref, 'HEAD', cwd);
}

export function originUrl(cwd: string, git: Git = createGitCli()): Promise<string | null> {
  return git.remoteUrl('origin', cwd);
}
