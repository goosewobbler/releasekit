import { type ChangelogEntryLineInput, type ChangelogRefsMode, renderChangelogEntryLine } from './changelogRefs.js';
import { groupChangelogSections } from './changelogSections.js';

export const PROJECT_WIDE_HEADING = 'Project-wide changes';

export interface ChangelogBlockEntry extends ChangelogEntryLineInput {
  type: string;
  breaking?: boolean;
}

interface SharedEntry {
  type: string;
  description: string;
  scope?: string;
  originalType?: string;
  issueIds?: readonly string[];
  prNumber?: string;
  breaking?: boolean;
  sharedPackage?: boolean;
}

const entryKey = (e: SharedEntry) => `${e.type}:${e.description}`;

export function unlistedEntries<T extends SharedEntry>(entries: readonly T[], listed: readonly SharedEntry[]): T[] {
  const keys = new Set(listed.map(entryKey));
  return entries.filter((e) => !keys.has(entryKey(e)));
}

// Distinct commits can share a type and description.
const changeKey = (e: SharedEntry) =>
  JSON.stringify([e.type, e.description, e.scope, e.originalType, e.prNumber, !!e.breaking, e.issueIds ?? []]);

function withoutCovered<T extends SharedEntry>(entries: readonly T[], covered: readonly SharedEntry[]): T[] {
  const keys = new Set(covered.map(changeKey));
  return entries.filter((e) => !keys.has(changeKey(e)));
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
  synthetic?: boolean;
}

interface Release<T> {
  packageName: string;
  version: string;
  entries: readonly T[];
}

/**
 * The entries of a bundled release that its primary shows: no placeholders, and for a shared package none that the
 * primary's project-wide block lists.
 */
export function shownBundledEntries<T extends BundledEntry>(
  release: { version: string; entries: readonly T[] },
  projectWide: readonly SharedEntry[],
  shared: boolean,
): T[] {
  return withoutCovered(
    release.entries.filter((e) => !e.synthetic && e.description !== `Update version to ${release.version}`),
    shared ? projectWide : [],
  );
}

/** `releases` holds the stored bundled releases and this run's changelog records. Versions left empty are dropped. */
function resolveBundled<T extends BundledEntry>(
  bundled: readonly { packageName: string; versions: readonly string[]; shared?: boolean }[] | undefined,
  releases: readonly Release<T>[],
  projectWide: readonly SharedEntry[],
): BundledPackage<T>[] {
  return (bundled ?? []).flatMap(({ packageName, versions, shared }) => {
    const visible = versions.flatMap((version) => {
      const release = releases.find((r) => r.packageName === packageName && r.version === version);
      const entries = release ? shownBundledEntries(release, projectWide, !!shared) : [];
      return entries.length > 0 ? [{ version, entries }] : [];
    });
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
  bundled?: readonly { packageName: string; versions: readonly string[]; shared?: boolean }[];
}

export interface PackageNotes<T> {
  projectWide: T[];
  bundled: BundledPackage<T>[];
}

/** What a changelog's notes show beyond its own entries: its project-wide entries and its bundled packages. */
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
  return { projectWide, bundled: resolveBundled(changelog.bundled, releases, projectWide) };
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
      p.entries,
      mode,
      repoUrl,
    ),
  );
}
