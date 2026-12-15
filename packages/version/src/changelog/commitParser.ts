import path from 'node:path';
import type { Preset } from '@releasekit/config';
import { startsWithVersion, type VersionChangelogEntry } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { type Commit, CommitParser } from 'conventional-commits-parser';
import { createPreset, resolveReverts } from '../core/presets.js';
import { log } from '../utils/logging.js';

type ChangelogEntry = VersionChangelogEntry;

// Non-conventional version-bump bookkeeping subjects (e.g. `Update version to 1.2.3`). Narrow by
// construction so a real change like "update version handling in the parser" is never swallowed.
const VERSION_BUMP_SUBJECT_REGEX = /^update (?:version to v?\d|package versions)\b/i;
/** Reserved for release commits, which record a release rather than a change. */
const RELEASE_COMMIT_PREFIX = 'chore: release ';

export interface CommitWithHash {
  hash: string;
  entry: ChangelogEntry;
}

export type ParsedCommit = Commit & { hash: string; message: string };

/** A range's commits, newest first, parsed once for the bump, the changelog and the commit check. */
export interface CommitRange {
  revisionRange: string;
  /** Every commit git listed, before reverts were resolved. */
  count: number;
  /** The commits left once reverts are resolved. */
  commits: ParsedCommit[];
  /** The `skip` commits git listed. */
  skipped: string[];
}

/** `paths` are pathspecs, relative to `projectDir` or absolute. `skip` commits are left out. A git failure is thrown. */
export async function readCommitRange(
  projectDir: string,
  revisionRange: string,
  preset: Preset,
  paths: string[] = ['.'],
  { skip, git = createGitCli() }: { skip?: ReadonlySet<string>; git?: Git } = {},
): Promise<CommitRange> {
  const output = await git.log({
    range: revisionRange,
    format: '%H|||%B---COMMIT_DELIMITER---',
    extraArgs: ['--no-merges'],
    paths,
    cwd: projectDir,
  });
  return { revisionRange, ...parseCommits(output, preset, skip) };
}

/** The commits that change `recordFile`: release bookkeeping, which no range counts. */
export async function recordCommits(recordFile: string, cwd: string, git: Git = createGitCli()): Promise<Set<string>> {
  const output = await git.log({
    range: 'HEAD',
    format: '%H',
    extraArgs: ['--no-merges', '--full-history'],
    paths: [recordFile],
    cwd,
  });
  return new Set(output.split('\n').filter(Boolean));
}

/**
 * The commits that change `recordFile` and other files too, other than release commits, by subject: a squash-merged
 * PR that edited the record by hand, whose other changes no range counts.
 */
export async function recordCommitsWithChanges(
  recordFile: string,
  cwd: string,
  git: Git = createGitCli(),
): Promise<Map<string, string>> {
  const output = await git.log({
    range: 'HEAD',
    format: '%x00%H|||%s',
    extraArgs: ['--no-merges', '--full-history', '--full-diff', '--name-only'],
    paths: [recordFile],
    cwd,
  });
  const found = new Map<string, string>();
  for (const block of output.split('\0').filter(Boolean)) {
    const [header = '', ...files] = block.split('\n').filter(Boolean);
    const [hash = '', subject = ''] = header.split('|||');
    if (
      !subject.startsWith(RELEASE_COMMIT_PREFIX) &&
      files.some((file) => path.basename(file) !== path.basename(recordFile))
    ) {
      found.set(hash, subject);
    }
  }
  return found;
}

/**
 * The range's merge commits whose subject (e.g. a PR title GitHub used as the merge message) calls for a bigger bump
 * than the commits they merge into `paths`. Ranges skip merge commits, so that bump is lost.
 */
export async function uncountedMerges(
  projectDir: string,
  revisionRange: string,
  preset: Preset,
  paths: string[],
  git: Git = createGitCli(),
): Promise<Array<{ hash: string; subject: string }>> {
  const merges = await git.log({
    range: revisionRange,
    format: '%H|||%P|||%s',
    extraArgs: ['--merges', '--full-history'],
    paths,
    cwd: projectDir,
  });
  const uncounted: Array<{ hash: string; subject: string }> = [];
  for (const line of merges.split('\n').filter(Boolean)) {
    const [hash, parents, subject] = line.split('|||');
    const [first, ...merged] = parents.split(' ');
    const mergeRank = bumpRank(preset, [parserFor(preset).parse(subject)]);
    if (mergeRank === 0 || merged.length === 0) {
      continue;
    }
    const branches = await Promise.all(
      merged.map((parent) =>
        git.log({
          range: `${first}..${parent}`,
          format: '%H|||%B---COMMIT_DELIMITER---',
          extraArgs: ['--no-merges'],
          paths,
          cwd: projectDir,
        }),
      ),
    );
    const commits = branches.flatMap((branch) => parseCommits(branch, preset).commits);
    if (commits.length > 0 && bumpRank(preset, commits) < mergeRank) {
      uncounted.push({ hash, subject });
    }
  }
  return uncounted;
}

const BUMP_RANKS = { patch: 1, minor: 2, major: 3 } as const;

function bumpRank(preset: Preset, commits: Commit[]): number {
  const bump = createPreset(preset).recommendBump(commits);
  return bump ? BUMP_RANKS[bump] : 0;
}

export function changelogEntriesOf(commits: ParsedCommit[]): ChangelogEntry[] {
  return commits.flatMap((commit) => toChangelogEntry(commit.message, commit) ?? []);
}

export async function extractAllChangelogEntriesWithHash(
  projectDir: string,
  revisionRange: string,
  preset: Preset,
  git: Git = createGitCli(),
): Promise<CommitWithHash[]> {
  try {
    // No path filter - repo-wide history (used to classify repo-level vs package commits).
    const output = await git.log({
      range: revisionRange,
      format: '%H|||%B---COMMIT_DELIMITER---',
      extraArgs: ['--no-merges'],
      cwd: projectDir,
    });

    return parseLog(output, preset);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    log(`Error extracting all commits with hash: ${errorMessage}`, 'error');
    return [];
  }
}

async function hashesTouching(
  git: Git,
  projectDir: string,
  revisionRange: string,
  paths: string[],
): Promise<Set<string>> {
  if (paths.length === 0) {
    return new Set();
  }
  const output = await git.log({
    range: revisionRange,
    format: '%H',
    // Without `--full-history`, history simplification hides a side branch whose merge leaves the paths unchanged.
    extraArgs: ['--no-merges', '--full-history'],
    paths,
    cwd: projectDir,
  });
  return new Set(output.split('\n').map((line) => line.trim()));
}

/**
 * Entries from commits that change nothing under `packageDirs`, the pathspecs every non-shared package owns. An entry
 * whose commit changes something under `sharedPackageDirs` is marked `sharedPackage`.
 */
export async function extractRepoLevelChangelogEntries(
  projectDir: string,
  revisionRange: string,
  preset: Preset,
  packageDirs: string[],
  sharedPackageDirs: string[],
  {
    skip = new Set(),
    onSkipped,
    git = createGitCli(),
  }: { skip?: ReadonlySet<string>; onSkipped?: (hashes: string[]) => Promise<void>; git?: Git } = {},
): Promise<ChangelogEntry[]> {
  try {
    const allCommits = await extractAllChangelogEntriesWithHash(projectDir, revisionRange, preset, git);
    const packageHashes = await hashesTouching(git, projectDir, revisionRange, packageDirs);
    const outsidePackages = allCommits.filter((commit) => !packageHashes.has(commit.hash));
    await onSkipped?.(outsidePackages.filter((commit) => skip.has(commit.hash)).map((commit) => commit.hash));
    const repoLevelCommits = outsidePackages.filter((commit) => !skip.has(commit.hash));

    if (repoLevelCommits.length > 0) {
      log(`Found ${repoLevelCommits.length} repo-level commit(s)`, 'debug');
    }

    const sharedHashes = await hashesTouching(git, projectDir, revisionRange, sharedPackageDirs);
    return repoLevelCommits.map((c) => (sharedHashes.has(c.hash) ? { ...c.entry, sharedPackage: true } : c.entry));
  } catch (error) {
    log(`Error extracting repo-level commits: ${error instanceof Error ? error.message : String(error)}`, 'warning');
    return [];
  }
}

/** As {@link readCommitRange}, but a git failure is logged and gives no entries. */
export async function extractChangelogEntriesFromCommits(
  projectDir: string,
  revisionRange: string,
  preset: Preset,
  paths: string[] = ['.'],
  git: Git = createGitCli(),
): Promise<ChangelogEntry[]> {
  try {
    return changelogEntriesOf((await readCommitRange(projectDir, revisionRange, preset, paths, { git })).commits);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (errorMessage.includes('ambiguous argument') && errorMessage.includes('unknown revision')) {
      const tagName = revisionRange.split('..')[0] || revisionRange;

      if (tagName.startsWith('v') && !tagName.includes('@')) {
        log(
          `Error: Tag "${tagName}" not found. If you're using package-specific tags (like "package-name@v1.0.0"), you may need to configure "tagTemplate" in your releasekit.config.json to use: \${packageName}@\${prefix}\${version}`,
          'error',
        );
      } else {
        log(
          `Error: Tag or revision "${tagName}" not found in the repository. Please check if this tag exists or if you need to fetch it from the remote.`,
          'error',
        );
      }
    } else {
      log(`Error extracting commits: ${errorMessage}`, 'error');
    }

    return [];
  }
}

const parsers = new Map<Preset, CommitParser>();

function parserFor(preset: Preset): CommitParser {
  let parser = parsers.get(preset);
  if (!parser) {
    parser = new CommitParser(createPreset(preset).parser);
    parsers.set(preset, parser);
  }
  return parser;
}

/** Parses `%H|||%B` log output, newest first, resolving reverts in the range. */
function parseCommits(
  output: string,
  preset: Preset,
  skip: ReadonlySet<string> = new Set(),
): Omit<CommitRange, 'revisionRange'> {
  const skipped: string[] = [];
  const commits = output.split('---COMMIT_DELIMITER---').flatMap((raw) => {
    const [hash, ...messageParts] = raw.split('|||');
    const message = messageParts.join('|||').trim();
    if (message && skip.has(hash.trim())) {
      skipped.push(hash.trim());
    }
    if (!message || skip.has(hash.trim())) {
      return [];
    }
    return [Object.assign(parserFor(preset).parse(message), { hash: hash.trim(), message })];
  });
  return { count: commits.length, commits: resolveReverts(commits, parserFor(preset)), skipped };
}

function parseLog(output: string, preset: Preset): CommitWithHash[] {
  return parseCommits(output, preset).commits.flatMap((commit) => {
    const entry = toChangelogEntry(commit.message, commit);
    return entry ? [{ hash: commit.hash, entry }] : [];
  });
}

function toChangelogEntry(trimmedMessage: string, commit: ParsedCommit): ChangelogEntry | null {
  const id = commit.hash.slice(0, 12);
  if (trimmedMessage.startsWith(RELEASE_COMMIT_PREFIX)) {
    return null;
  }

  const { type, scope, subject } = commit;

  if (type) {
    const body = trimmedMessage.split('\n').slice(1).join('\n');
    const changelogType = mapCommitTypeToChangelogType(type);

    // GitHub appends `(#N)` to squash-merge subjects. Pull it off so it renders as a labelled PR ref rather
    // than an autolink GitHub expands into a rich card, and so the changelog can tell PR from closed issue.
    const subjectRaw = subject ?? '';
    const prMatch = subjectRaw.match(/\s*\(#(\d+)\)\s*$/);
    const prNumber = prMatch ? `#${prMatch[1]}` : undefined;
    const subjectText = prMatch ? subjectRaw.slice(0, prMatch.index).trimEnd() : subjectRaw;

    // eslint-disable-next-line local/no-bare-issue-refs -- the "Fixes" footer example on the next line is a format sample, not a citation
    // issueIds (from footers like "Fixes #123") also includes the PR, so a consumer that ignores
    // prNumber still shows every ref.
    const bodyIssueIds = extractIssueIds(body);
    const issueIds = prNumber ? [prNumber, ...bodyIssueIds] : bodyIssueIds;

    return {
      id,
      type: changelogType,
      description: subjectText,
      scope: scope || undefined,
      issueIds: issueIds.length > 0 ? issueIds : undefined,
      prNumber,
      // Every note keyword is a breaking one, and the parser adds a note for a `!` header.
      ...(commit.notes.length > 0 && { breaking: true }),
      originalType: type,
    };
  }

  if (
    !trimmedMessage.startsWith('Merge') &&
    !startsWithVersion(trimmedMessage) &&
    !VERSION_BUMP_SUBJECT_REGEX.test(trimmedMessage)
  ) {
    const firstLine = trimmedMessage.split('\n')[0].trim();
    return {
      id,
      type: 'changed',
      description: firstLine,
    };
  }

  return null;
}

function mapCommitTypeToChangelogType(type: string): ChangelogEntry['type'] {
  switch (type) {
    case 'feat':
      return 'added';
    case 'fix':
      return 'fixed';
    case 'docs':
    case 'style':
    case 'refactor':
    case 'perf':
    case 'build':
    case 'ci':
      return 'changed';
    case 'revert':
      return 'removed';
    case 'chore':
      return 'changed';
    case 'test':
      // Not dropped: every merged change is listed (low-signal ones are demoted, not hidden).
      return 'changed';
    default:
      return 'changed';
  }
}

/** Drops fenced blocks and inline code spans, where a closing keyword is quoted rather than meant. */
function stripCode(body: string): string {
  let fence: string | undefined;
  return (
    body
      .split('\n')
      .filter((line) => {
        if (fence) {
          const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)?.[1];
          if (close?.[0] === fence[0] && close.length >= fence.length) {
            fence = undefined;
          }
          return false;
        }
        // Backticks later on the line make it an inline span, not a fence.
        fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1];
        return !fence;
      })
      .join('\n')
      // Single-line, so a stray backtick can't swallow refs on later lines. `|` is a non-word character: it keeps
      // "closes `x` #3" from matching and the \b before a keyword that follows a span.
      .replace(/`[^`\n]*`/g, '|')
  );
}

function extractIssueIds(body: string): string[] {
  // GitHub's closing keywords. Not the parser's references: its action covers every ref after the keyword on the line.
  const issueRegex = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi;
  const issueIds: string[] = [];
  const prose = stripCode(body);

  let match: RegExpExecArray | null = issueRegex.exec(prose);
  while (match !== null) {
    issueIds.push(`#${match[1]}`);
    match = issueRegex.exec(prose);
  }

  return issueIds;
}
