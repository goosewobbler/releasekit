import type { Preset } from '@releasekit/config';
import createAngularPreset from 'conventional-changelog-angular';
import createConventionalCommitsPreset from 'conventional-changelog-conventionalcommits';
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
 * Drops each commit that a revert in `commits` (newest first) undoes, and each revert whose commits are all there. A
 * git `Revert "X"` that stays is typed `revert`, and a `Reapply "X"` that stays is read as `X`, so it bumps like the
 * original change. Reverts pair by hash, since a squash merge's ` (#N)` suffix breaks a title match, so each commit
 * needs its `hash`.
 */
export function resolveReverts<C extends RevertFields>(commits: Iterable<C>, parser: CommitParser): C[] {
  const resolved = [...commits].map((commit) => {
    const reverting = revertOf(commit);
    // `commit.revert` keeps only the first hash, and a squashed `revert:` commit can name several.
    const targets = reverting?.hashes ?? (commit.revert ? revertedHashes(commit) : []);
    return { commit, reverting, targets };
  });
  const inRange = new Set(resolved.map(({ commit }) => commit.hash));
  // Newest first, a commit's reverts come before it, so a revert that is itself undone undoes nothing.
  const undone = new Set<string>();
  for (const { commit, targets } of resolved) {
    if (!commit.hash || !undone.has(commit.hash)) {
      for (const hash of targets) {
        undone.add(hash);
      }
    }
  }
  return resolved
    .filter(
      ({ commit, targets }) =>
        !(commit.hash && undone.has(commit.hash)) &&
        !(targets.length > 0 && targets.every((hash) => inRange.has(hash))),
    )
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
  const hashes = revertedHashes({ body, footer });
  return hashes.length > 0 ? { hashes, subject, reapply: reverts % 2 === 0 } : null;
}

function revertedHashes({ body, footer }: Pick<RevertFields, 'body' | 'footer'>): string[] {
  return [...`${body ?? ''}\n${footer ?? ''}`.matchAll(REVERTED_HASH_PATTERN)].map((match) => match[1]);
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
