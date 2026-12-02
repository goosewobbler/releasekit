import { createGitCli, type Git } from '@releasekit/git';
import { parseVersionRecord, VERSION_RECORD_FILE, type VersionRecordEntries } from './versionRecord.js';

/** A recorded release: the version, and the commit it was computed at. */
export interface RecordedRelease {
  version: string;
  at: string;
}

/**
 * Each package's releases, oldest first and keyed as the record keys them, from every committed version of the record
 * in `HEAD`'s history. Releases from before a repo's first record aren't in it.
 */
export async function recordedReleases(
  root: string,
  git: Git = createGitCli(),
): Promise<Map<string, RecordedRelease[]>> {
  const log = await git.log({
    range: 'HEAD',
    format: '%H',
    extraArgs: ['--full-history'],
    paths: [VERSION_RECORD_FILE],
    cwd: root,
  });
  const releases = new Map<string, RecordedRelease[]>();
  for (const commit of log.split('\n').filter(Boolean).reverse()) {
    const text = await git.readFileAt(commit, VERSION_RECORD_FILE, root);
    let entries: VersionRecordEntries;
    try {
      entries = text ? parseVersionRecord(text) : {};
    } catch {
      // A past record that doesn't parse has nothing to add.
      continue;
    }
    for (const [key, { version, at }] of Object.entries(entries)) {
      const known = releases.get(key) ?? [];
      if (!known.some((release) => release.version === version && release.at === at)) {
        releases.set(key, [...known, { version, at }]);
      }
    }
  }
  return releases;
}
