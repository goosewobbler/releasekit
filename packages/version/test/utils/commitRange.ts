import type { VersionChangelogEntry } from '@releasekit/core';
import type { CommitRange, ParsedCommit } from '../../src/changelog/commitParser.js';

/** A range whose commits stand in for the changelog entries they give, read back by {@link entriesOfRange}. */
export function rangeOf(entries: VersionChangelogEntry[]): CommitRange {
  return { revisionRange: 'HEAD', count: entries.length, commits: entries as unknown as ParsedCommit[], skipped: [] };
}

export function entriesOfRange(commits: ParsedCommit[]): VersionChangelogEntry[] {
  return commits as unknown as VersionChangelogEntry[];
}
