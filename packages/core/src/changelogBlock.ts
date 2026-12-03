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
  sharedPackage?: boolean;
}

const entryKey = (e: SharedEntry) => `${e.type}:${e.description}`;

export function unlistedEntries<T extends SharedEntry>(entries: readonly T[], listed: readonly SharedEntry[]): T[] {
  const keys = new Set(listed.map(entryKey));
  return entries.filter((e) => !keys.has(entryKey(e)));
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

/**
 * `releases` holds the stored bundled releases and this run's changelog records. Placeholder entries and entries
 * already covered by the primary's project-wide block are dropped.
 */
export function resolveBundled<T extends BundledEntry>(
  bundled: readonly { packageName: string; versions: readonly string[] }[] | undefined,
  releases: readonly { packageName: string; version: string; entries: readonly T[] }[],
  covered: readonly SharedEntry[] = [],
): BundledPackage<T>[] {
  return (bundled ?? []).flatMap(({ packageName, versions }) => {
    const resolved = versions.map((version) => ({
      version,
      entries: unlistedEntries(
        (releases.find((r) => r.packageName === packageName && r.version === version)?.entries ?? []).filter(
          (e) => !e.synthetic && e.description !== `Update version to ${version}`,
        ),
        covered,
      ),
    }));
    // Without exclusions, keep the original range endpoints even when an endpoint held only a placeholder.
    const visible = covered.length > 0 ? resolved.filter((release) => release.entries.length > 0) : resolved;
    const entries = visible.flatMap((release) => release.entries);
    const first = visible[0];
    const last = visible.at(-1);
    if (!first || !last || entries.length === 0) {
      return [];
    }
    return [
      {
        packageName,
        ...(visible.length > 1 ? { firstVersion: first.version } : {}),
        version: last.version,
        entries,
      },
    ];
  });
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
