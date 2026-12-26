import { type ChangelogEntryLineInput, type ChangelogRefsMode, renderChangelogEntryLine } from './changelogRefs.js';
import { groupChangelogSections } from './changelogSections.js';
import type { VersionBundledPackage } from './types.js';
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
  entries: T[];
}

interface BundledEntry extends SharedEntry {
  description: string;
  primaries?: readonly string[];
  synthetic?: boolean;
}

interface Release<T> {
  packageName: string;
  version: string;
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

/** Moves each prerelease's entries into the next stable version, leaving prereleases that none follows. */
function foldPrereleases<T>(
  releases: readonly { version: string; entries: T[] }[],
): { version: string; entries: T[] }[] {
  const folded: { version: string; entries: T[] }[] = [];
  let pending: { version: string; entries: T[] }[] = [];
  for (const release of releases) {
    pending.push(release);
    if (!isPrerelease(release.version)) {
      folded.push({ version: release.version, entries: pending.flatMap((r) => r.entries) });
      pending = [];
    }
  }
  return [...folded, ...pending];
}

function resolveBundled<T extends BundledEntry>(
  bundled: readonly VersionBundledPackage[] | undefined,
  releases: readonly Release<T>[],
  primary: { packageName: string; version: string; entries: readonly Change[]; projectWide: readonly Change[] },
): BundledPackage<T>[] {
  const listed = new Set<string>();
  return (bundled ?? []).flatMap(({ packageName, versions }) => {
    const shown = versions.map((version) => {
      const release = releases.find((r) => r.packageName === packageName && r.version === version);
      const entries = release ? shownBundledEntries(release, primary) : [];
      return { version, entries: entries.filter((e) => !(e.id && listed.has(e.id))) };
    });
    for (const { id } of shown.flatMap((release) => release.entries)) {
      if (id) {
        listed.add(id);
      }
    }
    const visible = (isPrerelease(primary.version) ? shown : foldPrereleases(shown)).filter(
      (release) => release.entries.length > 0,
    );
    const first = visible[0];
    const last = visible.at(-1);
    if (!first || !last) {
      return [];
    }
    return [
      {
        packageName,
        ...(visible.length > 1 ? { firstVersion: first.version } : {}),
        version: last.version,
        entries: visible.flatMap((release) => release.entries),
      },
    ];
  });
}

interface NotesChangelog<T> extends Release<T> {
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
): PackageNotes<T> {
  const projectWide = sharedPackageEntriesOf(changelog, run.sharedEntries ?? []);
  const releases = [...(run.bundledReleases ?? []), ...run.changelogs];
  return {
    projectWide,
    bundled: resolveBundled(changelog.bundled, releases, { ...changelog, projectWide }),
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
    renderChangelogBlock(
      `${p.packageName} ${p.firstVersion ? `${p.firstVersion} → ` : ''}${p.version}`,
      level,
      p.entries.map(underPackageHeading),
      mode,
      repoUrl,
    ),
  );
}
