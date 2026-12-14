import type { Preset } from '@releasekit/config';
import createAngularPreset from 'conventional-changelog-angular';
import createConventionalCommitsPreset from 'conventional-changelog-conventionalcommits';
import { filterRevertedCommitsSync } from 'conventional-commits-filter';
import type { Commit, CommitParser, ParserOptions } from 'conventional-commits-parser';

const HEADER_PATTERN = /^(\w+)(?:\(([^)]+)\))?!?: (.+)$/;
const BREAKING_HEADER_PATTERN = /^(\w+)(?:\(([^)]+)\))?!: (.+)$/;
const REVERTED_HASH_PATTERN = /^This reverts commit (\w+)/gm;
const REVERT_LAYER_PATTERN = /^(Revert|Reapply) "(.*)"$/;
const SQUASH_SUFFIX_PATTERN = /(?: \(#\d+\))+$/;
const BUMP_LEVELS = ['major', 'minor', 'patch'] as const;
const NO_FIELDS = /(?!)/;

type RevertFields = Pick<Commit, 'header' | 'body' | 'footer' | 'revert'> & { hash?: string | null };

/** The parts of a conventional-changelog preset releasekit uses. */
interface PresetModule {
  parser?: ParserOptions;
  whatBump: (commits: Commit[]) => { level?: number } | null | undefined;
}

export interface ReleasePreset {
  parser: ParserOptions;
  /** The bump a range's parsed commits call for, with their reverts already resolved. */
  recommendBump: (commits: Commit[]) => (typeof BUMP_LEVELS)[number] | undefined;
}

function createAngularPresetWithSpecNoteKeywords(): PresetModule {
  const preset = (createAngularPreset as () => PresetModule)();
  return {
    ...preset,
    parser: { ...preset.parser, noteKeywords: [...(preset.parser?.noteKeywords ?? []), 'BREAKING-CHANGE'] },
  };
}

// Imported statically so they resolve from releasekit's own dependencies in any install layout, bundled dist included.
const PRESETS: Record<Preset, () => PresetModule> = {
  angular: createAngularPresetWithSpecNoteKeywords,
  conventionalcommits: createConventionalCommitsPreset as () => PresetModule,
};

/** The preset with releasekit's header rules. The bump and the changelog both parse with its `parser`. */
export function createPreset(name: Preset): ReleasePreset {
  const preset = PRESETS[name]();
  return {
    parser: {
      ...preset.parser,
      headerPattern: HEADER_PATTERN,
      breakingHeaderPattern: BREAKING_HEADER_PATTERN,
      // The log carries no field markers, and the default pattern reads any `-word-` body line as one.
      fieldPattern: NO_FIELDS,
    },
    recommendBump: (commits) => {
      // conventionalcommits' whatBump re-reads `!` from the raw header with its own greedy scope pattern. The
      // parser has already turned a `!` header into a note, so hiding the header leaves the parse to decide.
      const result = preset.whatBump(commits.map((commit) => ({ ...commit, header: null }) as Commit));
      return typeof result?.level === 'number' ? BUMP_LEVELS[result.level] : undefined;
    },
  };
}

/**
 * Drops each commit that a revert in `commits` (newest first) undoes, along with the revert, and treats `Reapply "X"`
 * as `X` when its revert isn't in `commits`, so it bumps like the original change. Each commit needs its `hash`.
 */
export function resolveReverts<C extends RevertFields>(commits: Iterable<C>, parser: CommitParser): C[] {
  const resolved = [...commits].map((commit) => ({ commit, reverting: revertOf(commit) }));
  // Oldest first, so a revert of a revert counts every record the commit it names expands to. Revert messages that
  // each name several earlier reverts grow the sum exponentially, so it's capped at the range's commit count.
  const revertCounts = new Map<C['hash'], number>();
  for (const { commit, reverting } of [...resolved].reverse()) {
    const count = reverting?.hashes.reduce((sum, hash) => sum + (revertCounts.get(hash) ?? 1), 0) ?? 1;
    revertCounts.set(commit.hash, Math.min(count, resolved.length));
  }
  const keyed = resolved.flatMap(({ commit, reverting }) => {
    // Pairs by hash alone, since a squash merge's ` (#N)` suffix breaks the preset's title match.
    return (reverting?.hashes ?? [null]).flatMap((hash) => {
      // A later revert names a multi-revert squash once, but must cancel every record that squash expands to.
      const count = hash === null ? 1 : (revertCounts.get(hash) ?? 1);
      return Array.from({ length: count }, () => ({
        commit,
        reverting,
        header: commit.header,
        hash: commit.hash,
        revert: hash === null ? commit.revert : { hash },
      }));
    });
  });
  const seen = new Set<C>();
  return [...filterRevertedCommitsSync(keyed)]
    .filter(({ commit }) => {
      if (seen.has(commit)) {
        return false;
      }
      seen.add(commit);
      return true;
    })
    .map(({ commit, reverting }) => {
      if (!reverting) {
        return commit;
      }
      const subject = reverting.reapply ? reverting.subject : `revert: ${commit.header}`;
      const message = [subject, commit.body, commit.footer].filter(Boolean).join('\n\n');
      return { ...commit, ...parser.parse(message) } as C;
    });
}

/** A revert or reapply that names the commits it undoes, with the subject it wraps. */
function revertOf({
  header,
  body,
  footer,
}: RevertFields): { hashes: string[]; subject: string; reapply: boolean } | null {
  const { subject, reverts } = unwrapReverts(header ?? '');
  if (reverts === 0) {
    return null;
  }
  const hashes = [
    ...new Set([...`${body ?? ''}\n${footer ?? ''}`.matchAll(REVERTED_HASH_PATTERN)].map((match) => match[1])),
  ];
  return hashes.length > 0 ? { hashes, subject, reapply: reverts % 2 === 0 } : null;
}

/** `Reapply` is git's title for a revert of a revert, so it counts as two: an even count means the change is back. */
function unwrapReverts(header: string): { subject: string; reverts: number } {
  let subject = header;
  let reverts = 0;
  for (;;) {
    const match = subject.replace(SQUASH_SUFFIX_PATTERN, '').match(REVERT_LAYER_PATTERN);
    if (!match) {
      return { subject, reverts };
    }
    reverts += match[1] === 'Reapply' ? 2 : 1;
    subject = match[2];
  }
}
