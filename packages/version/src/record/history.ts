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
 * `HEAD`'s history and then `latest`, the run's own record. A path that held another package before keeps only its
 * current package's releases. A package that moved keeps its releases from before the move when its name is unique in
 * `latest`. Of a package's releases from before the record, only the last one seeding recorded is in it.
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

  // One track per package at a path, in the order the snapshots first and last name it there.
  const tracks = new Map<
    string,
    { key: string; name: string; first: number; last: number; releases: RecordedRelease[] }
  >();
  for (const [i, entries] of [...snapshots, latest].entries()) {
    for (const [key, { name, version, at }] of Object.entries(entries)) {
      const id = `${key}\0${name}`;
      const track = tracks.get(id) ?? { key, name, first: i, last: i, releases: [] };
      track.last = i;
      // A later snapshot that moves a release's `at`, or renumbers the release at an `at`, corrects it.
      const index = track.releases.findIndex((release) => release.version === version || release.at === at);
      track.releases =
        index < 0
          ? [...track.releases, { version, at }]
          : track.releases.map((release, j) => (j === index ? { version, at } : release));
      tracks.set(id, track);
    }
  }

  const releases = new Map<string, RecordedRelease[]>();
  const latestNames = Object.values(latest).map((entry) => entry.name);
  for (const [key, { name }] of Object.entries(latest)) {
    const own = tracks.get(`${key}\0${name}`);
    const first = own?.first ?? snapshots.length;
    const moved =
      latestNames.filter((other) => other === name).length === 1
        ? [...tracks.values()].filter(
            (track) =>
              track.name === name && track.key !== key && !Object.hasOwn(latest, track.key) && track.last < first,
          )
        : [];
    const list = [...moved.flatMap((track) => track.releases), ...(own?.releases ?? [])];
    const byVersion = new Map(list.map((release) => [release.version, release]));
    releases.set(
      key,
      [...byVersion.values()].sort((a, b) => semver.compare(a.version, b.version)),
    );
  }
  return releases;
}
