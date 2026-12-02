import { createGitCli, type Git } from '@releasekit/git';
import { parseVersionRecord, VERSION_RECORD_FILE, type VersionRecordEntries } from './versionRecord.js';

/** A recorded release: the version, and the commit it was computed at. */
export interface RecordedRelease {
  version: string;
  at: string;
}

/**
 * Each package's releases, oldest first and keyed as the record keys them, from every committed version of the record
 * in `HEAD`'s history. Of a package's releases from before the record, only the last one seeding recorded is in it.
 */
export async function recordedReleases(
  root: string,
  git: Git = createGitCli(),
): Promise<Map<string, RecordedRelease[]>> {
  const log = await git.log({
    range: 'HEAD',
    format: '%H',
    extraArgs: ['--full-history', '--topo-order'],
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
      // A later commit that changes a release's `at` corrects it in place.
      const index = known.findIndex((release) => release.version === version);
      releases.set(
        key,
        index < 0 ? [...known, { version, at }] : known.map((release, i) => (i === index ? { version, at } : release)),
      );
    }
  }
  return releases;
}
