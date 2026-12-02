import { createGitCli, type Git } from '@releasekit/git';
import semver from 'semver';
import { parseVersionRecord, VERSION_RECORD_FILE, type VersionRecordEntries } from './versionRecord.js';

const READ_BATCH = 16;

/** A recorded release: the version, and the commit it was computed at. */
export interface RecordedRelease {
  version: string;
  at: string;
}

/**
 * Each package's releases by version, keyed as the record keys them, from every committed version of the record in
 * `HEAD`'s history and then `latest`, the run's own record. A package that moved keeps its earlier releases when its
 * name is unique in `latest`. Of a package's releases from before the record, only the last one seeding recorded is in
 * it.
 */
export async function recordedReleases(
  root: string,
  latest: VersionRecordEntries,
  git: Git = createGitCli(),
): Promise<Map<string, RecordedRelease[]>> {
  const log = await git.log({
    range: 'HEAD',
    format: '%H',
    extraArgs: ['--full-history', '--topo-order'],
    paths: [VERSION_RECORD_FILE],
    cwd: root,
  });
  const snapshots: VersionRecordEntries[] = [];
  const commits = log.split('\n').filter(Boolean).reverse();
  const texts: Array<string | null> = [];
  for (let i = 0; i < commits.length; i += READ_BATCH) {
    const batch = commits.slice(i, i + READ_BATCH);
    texts.push(...(await Promise.all(batch.map((commit) => git.readFileAt(commit, VERSION_RECORD_FILE, root)))));
  }
  for (const text of texts) {
    try {
      snapshots.push(text ? parseVersionRecord(text) : {});
    } catch {
      // A past record that doesn't parse has nothing to add.
    }
  }
  const releases = new Map<string, RecordedRelease[]>();
  const names = new Map<string, string>();
  const add = (key: string, { version, at }: RecordedRelease) => {
    const known = releases.get(key) ?? [];
    // A later snapshot that moves a release's `at`, or renumbers the release at an `at`, corrects it.
    const index = known.findIndex((release) => release.version === version || release.at === at);
    releases.set(
      key,
      index < 0 ? [...known, { version, at }] : known.map((release, i) => (i === index ? { version, at } : release)),
    );
  };
  for (const entries of [...snapshots, latest]) {
    for (const [key, { name, version, at }] of Object.entries(entries)) {
      names.set(key, name);
      add(key, { version, at });
    }
  }
  for (const [key, list] of [...releases]) {
    const movedTo = Object.entries(latest).filter(([, entry]) => entry.name === names.get(key));
    if (!Object.hasOwn(latest, key) && movedTo.length === 1) {
      const [newKey] = movedTo[0] as [string, unknown];
      releases.delete(key);
      for (const release of [...list].reverse()) {
        add(newKey, release);
      }
    }
  }
  return new Map([...releases].map(([key, list]) => [key, list.sort((a, b) => semver.compare(a.version, b.version))]));
}
