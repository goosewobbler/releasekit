import {
  type ChangelogEntryLineInput,
  type ChangelogRefsMode,
  parseGitHubOwnerRepo,
  renderChangelogEntryLine,
} from './changelogRefs.js';
import { groupChangelogSections } from './changelogSections.js';
import type { VersionBundledPackage } from './types.js';
import { matchesPackageName, startsWithPackageName } from './utils.js';
import { isPrerelease } from './version.js';

export const PROJECT_WIDE_HEADING = 'Project-wide changes';

export interface ChangelogBlockEntry extends ChangelogEntryLineInput {
  type: string;
  packageScope?: string;
  breaking?: boolean;
}

export interface Change {
  id?: string;
}

interface SharedEntry extends Change {
  sharedPackage?: boolean;
}

export class ChangeIndex<V> {
  private readonly byId = new Map<string, V>();

  get({ id }: Change): V | undefined {
    return id ? this.byId.get(id) : undefined;
  }

  has(change: Change): boolean {
    return this.get(change) !== undefined;
  }

  /** Unlike `Map.set`, the first value set for a change wins. */
  set({ id }: Change, value: V): void {
    if (id && !this.byId.has(id)) {
      this.byId.set(id, value);
    }
  }
}

export function unlistedEntries<T extends Change>(entries: readonly T[], listed: readonly Change[]): T[] {
  const index = new ChangeIndex<true>();
  for (const l of listed) {
    index.set(l, true);
  }
  return entries.filter((e) => !index.has(e));
}

/** A shared package's own changelog already lists its commits. */
function sharedPackageEntriesFor<T extends SharedEntry>(shared: readonly T[], own: readonly SharedEntry[]): T[] {
  return unlistedEntries(
    shared.filter((e) => e.sharedPackage),
    own,
  );
}

/** Older manifests don't record a changelog's own shared-package entries, so they're picked from the run's. */
export function sharedPackageEntriesOf<T extends SharedEntry>(
  changelog: { entries: readonly SharedEntry[]; sharedPackageEntries?: readonly T[] },
  sharedEntries: readonly T[],
): T[] {
  return changelog.sharedPackageEntries
    ? [...changelog.sharedPackageEntries]
    : sharedPackageEntriesFor(sharedEntries, changelog.entries);
}

export function renderChangelogSections(
  entries: readonly ChangelogBlockEntry[],
  level: number,
  mode: ChangelogRefsMode,
  repoUrl: string | null,
): string[] {
  const hashes = '#'.repeat(level);
  return groupChangelogSections(entries, (e) => e).map(
    (section) =>
      `${hashes} ${section.label}\n\n${section.items.map((e) => renderChangelogEntryLine(e, mode, repoUrl)).join('\n')}`,
  );
}

export function renderChangelogBlock(
  heading: string,
  level: number,
  entries: readonly ChangelogBlockEntry[],
  mode: ChangelogRefsMode,
  repoUrl: string | null,
): string {
  return [`${'#'.repeat(level)} ${heading}`, ...renderChangelogSections(entries, level + 1, mode, repoUrl)].join(
    '\n\n',
  );
}

export interface BundledPackage<T> {
  packageName: string;
  /** Set when the package released more than once in the range. */
  firstVersion?: string;
  version: string;
  /** The package's own GitHub releases, when it has them. `entries` then holds only its breaking changes. */
  releases?: { version: string; url: string }[];
  entries: T[];
  /** The entries left to `releases`, which still count for contributor credits. */
  linkedEntries?: T[];
}

interface BundledEntry extends SharedEntry {
  description: string;
  primaries?: readonly string[];
  synthetic?: boolean;
  breaking?: boolean;
}

interface Release<T> {
  packageName: string;
  version: string;
  tag?: string;
  entries: readonly T[];
}

export function shownBundledEntries<T extends BundledEntry>(
  release: { version: string; entries: readonly T[] },
  primary: { packageName: string; entries: readonly Change[]; projectWide: readonly Change[] },
): T[] {
  return unlistedEntries(
    release.entries.filter(
      (e) =>
        !e.synthetic &&
        e.description !== `Update version to ${release.version}` &&
        (!e.primaries || e.primaries.includes(primary.packageName)),
    ),
    [...primary.entries, ...primary.projectWide],
  );
}

type ShownRelease<T> = Omit<Release<T>, 'packageName'>;

/** Moves each prerelease's entries into the next stable version, leaving prereleases that none follows. */
function foldPrereleases<T>(releases: readonly ShownRelease<T>[]): ShownRelease<T>[] {
  const folded: ShownRelease<T>[] = [];
  let pending: ShownRelease<T>[] = [];
  for (const release of releases) {
    pending.push(release);
    if (!isPrerelease(release.version)) {
      folded.push({ ...release, entries: pending.flatMap((r) => r.entries) });
      pending = [];
    }
  }
  return [...folded, ...pending];
}

/** The `publish.githubRelease` settings that decide which packages get a GitHub release of their own. */
export interface PackageReleaseSettings {
  perPackage: boolean;
  skipPackages: readonly string[];
}

/** Without a repository URL, a changelog's refs and releases aren't linked. */
export function repoUrlFallback(changelogs: readonly { repoUrl?: string | null }[]): string | null {
  const repository = process.env.GITHUB_REPOSITORY;
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  return changelogs.find((c) => c.repoUrl)?.repoUrl ?? (repository ? `${server}/${repository}` : null);
}

/** `undefined` unless every version can be linked. */
function releaseLinks(
  packageName: string,
  shown: readonly ShownRelease<unknown>[],
  repoUrl: string | null,
  githubRelease: PackageReleaseSettings | undefined,
): { version: string; url: string }[] | undefined {
  const repo = repoUrl ? parseGitHubOwnerRepo(repoUrl) : null;
  if (
    !repo ||
    !githubRelease?.perPackage ||
    githubRelease.skipPackages.some((name) => matchesPackageName(name, packageName))
  ) {
    return undefined;
  }
  // A tag that doesn't name the package can be another's too, and so can its release.
  // GitHub shows the tag's page here until the release is published.
  const linked = shown.flatMap(({ version, tag }) =>
    tag && startsWithPackageName(tag, packageName)
      ? [{ version, url: `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}` }]
      : [],
  );
  return linked.length === shown.length ? linked : undefined;
}

function resolveBundled<T extends BundledEntry>(
  bundled: readonly VersionBundledPackage[] | undefined,
  releases: readonly Release<T>[],
  primary: {
    packageName: string;
    version: string;
    repoUrl: string | null;
    entries: readonly Change[];
    projectWide: readonly Change[];
  },
  githubRelease: PackageReleaseSettings | undefined,
): BundledPackage<T>[] {
  const listed = new Set<string>();
  return (bundled ?? []).flatMap(({ packageName, versions }) => {
    const shown = versions.map((version) => {
      const release = releases.find((r) => r.packageName === packageName && r.version === version);
      const entries = release ? shownBundledEntries(release, primary) : [];
      return { version, tag: release?.tag, entries: entries.filter((e) => !(e.id && listed.has(e.id))) };
    });
    const visible = (isPrerelease(primary.version) ? shown : foldPrereleases(shown)).filter(
      (release) => release.entries.length > 0,
    );
    const first = visible[0];
    const last = visible.at(-1);
    if (!first || !last) {
      return [];
    }
    const ownReleases = releaseLinks(packageName, visible, primary.repoUrl, githubRelease);
    const all = visible.flatMap((release) => release.entries);
    const entries = ownReleases ? all.filter((e) => e.breaking) : all;
    for (const { id } of entries) {
      if (id) {
        listed.add(id);
      }
    }
    return [
      {
        packageName,
        ...(visible.length > 1 ? { firstVersion: first.version } : {}),
        version: last.version,
        ...(ownReleases ? { releases: ownReleases, linkedEntries: all.filter((e) => !e.breaking) } : {}),
        entries,
      },
    ];
  });
}

interface NotesChangelog<T> extends Release<T> {
  repoUrl?: string | null;
  sharedPackageEntries?: readonly T[];
  bundled?: readonly VersionBundledPackage[];
}

export interface PackageNotes<T> {
  projectWide: T[];
  bundled: BundledPackage<T>[];
}

export function resolvePackageNotes<T extends BundledEntry>(
  run: {
    changelogs: readonly NotesChangelog<T>[];
    sharedEntries?: readonly T[];
    bundledReleases?: readonly Release<T>[];
  },
  changelog: NotesChangelog<T>,
  githubRelease?: PackageReleaseSettings,
): PackageNotes<T> {
  const projectWide = sharedPackageEntriesOf(changelog, run.sharedEntries ?? []);
  const releases = [...(run.bundledReleases ?? []), ...run.changelogs];
  const repoUrl = changelog.repoUrl ?? repoUrlFallback(run.changelogs);
  return {
    projectWide,
    bundled: resolveBundled(changelog.bundled, releases, { ...changelog, repoUrl, projectWide }, githubRelease),
  };
}

export function underPackageHeading<T extends { scope?: string; packageScope?: string }>(entry: T): T {
  return { ...entry, scope: (entry.packageScope ?? entry.scope) || undefined };
}

export function renderBundledBlocks(
  packages: readonly BundledPackage<ChangelogBlockEntry>[],
  level: number,
  mode: ChangelogRefsMode,
  repoUrl: string | null,
): string[] {
  return packages.map((p) =>
    [
      `${'#'.repeat(level)} ${p.packageName} ${p.firstVersion ? `${p.firstVersion} → ` : ''}${p.version}`,
      ...(p.releases ? [`Release notes: ${p.releases.map((r) => `[${r.version}](${r.url})`).join(', ')}`] : []),
      ...renderChangelogSections(p.entries.map(underPackageHeading), level + 1, mode, repoUrl),
    ].join('\n\n'),
  );
}
