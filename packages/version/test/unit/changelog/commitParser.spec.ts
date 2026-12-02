import { createFakeGit, type Git } from '@releasekit/git';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractAllChangelogEntriesWithHash,
  extractChangelogEntriesFromCommits,
  extractRepoLevelChangelogEntries,
  recordCommits,
  uncountedMerges,
} from '../../../src/changelog/commitParser.js';

vi.mock('../../../src/utils/logging.js', () => ({
  log: vi.fn(),
}));

const RANGE = 'v1.0.0..v1.1.0';
const PRESET = 'conventionalcommits';

const DELIMITER = '---COMMIT_DELIMITER---';
/** A fake `git log` listing `messages` (delimiter-joined) under made-up hashes. */
const gitWithLog = (messages: string): Git => {
  const output = messages
    .split(DELIMITER)
    .map((m, i) => `${i}|||${m}`)
    .join(DELIMITER);
  return createFakeGit({ commits: { '*': output } });
};

describe('Commit Parser', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('should extract changelog entries from conventional commits', async () => {
    const mockGitOutput = [
      'feat(core): add new feature',
      'fix(ui): resolve layout issue',
      'docs: update README',
      'chore: update dependencies',
      'refactor(api): simplify logic',
      'test: add new tests',
      'style: format code',
      'perf(core): improve performance',
      'build: update build config',
      'ci: update CI workflow',
      'revert: revert previous commit',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(11);

    expect(entries.find((e) => e.description === 'add new feature')).toEqual(
      expect.objectContaining({ type: 'added', scope: 'core' }),
    );
    expect(entries.find((e) => e.description === 'resolve layout issue')).toEqual(
      expect.objectContaining({ type: 'fixed', scope: 'ui' }),
    );
    expect(entries.find((e) => e.description === 'update README')).toEqual(
      expect.objectContaining({ type: 'changed', scope: undefined }),
    );
    // `test:` maps to Changed rather than being dropped.
    expect(entries.find((e) => e.description === 'add new tests')).toEqual(
      expect.objectContaining({ type: 'changed', scope: undefined }),
    );
    expect(entries.find((e) => e.description === 'revert previous commit')).toEqual(
      expect.objectContaining({ type: 'removed', scope: undefined }),
    );
  });

  it('should extract breaking changes from commit messages', async () => {
    const mockGitOutput = [
      'feat(core)!: breaking change',
      'fix(api): another fix\n\nBREAKING CHANGE: This breaks the API',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ description: 'breaking change', breaking: true });
    expect(entries[1]).toMatchObject({ description: 'another fix', breaking: true });
  });

  it('should extract issue IDs from commit messages', async () => {
    const mockGitOutput = [
      'fix(api): fix bug\n\nFixes #123',
      'feat(ui): add feature\n\nCloses #456\nResolves #789',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.description === 'fix bug')?.issueIds).toContain('#123');

    const featureEntry = entries.find((e) => e.description === 'add feature');
    expect(featureEntry?.issueIds).toContain('#456');
    expect(featureEntry?.issueIds).toContain('#789');
  });

  it('should take only whole closing keywords, with an optional colon, as closed issues', async () => {
    const mockGitOutput = [
      'fix(api): patch serializer (#503)\n\nuse the prefix #12 style\nhotfix #3 follow-up\n\nCloses: #500\nFixed #499\nresolved #498\nclosed #497',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries[0].issueIds).toEqual(['#503', '#500', '#499', '#498', '#497']);
  });

  it('should ignore closing keywords inside inline code and fenced blocks', async () => {
    const mockGitOutput = [
      'fix(notes): respect refs (#995)\n\nThe body still had `(PR #5 · closes #3)`.\n\n```\nfixes #4\n```\n\n```npm i x```\nCloses #992',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries[0].issueIds).toEqual(['#995', '#992']);
  });

  it('should treat a trailing (#N) on the subject as the PR and strip it from the description', async () => {
    const mockGitOutput = ['feat(release): hierarchical selection (#471)'].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(1);
    expect(entries[0].description).toBe('hierarchical selection');
    expect(entries[0].prNumber).toBe('#471');
    expect(entries[0].issueIds).toEqual(['#471']);
  });

  it('should separate the squash-merge PR from the issues its body closes', async () => {
    const mockGitOutput = ['fix(api): patch serializer (#503)\n\nCloses #500\nFixes #499'].join(
      '---COMMIT_DELIMITER---',
    );

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(1);
    expect(entries[0].description).toBe('patch serializer');
    expect(entries[0].prNumber).toBe('#503');
    // PR first, then closed issues in body order.
    expect(entries[0].issueIds).toEqual(['#503', '#500', '#499']);
  });

  it('should leave prNumber undefined when the subject has no trailing (#N)', async () => {
    const mockGitOutput = ['fix(api): fix bug\n\nFixes #123'].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(1);
    expect(entries[0].prNumber).toBeUndefined();
    expect(entries[0].issueIds).toEqual(['#123']);
  });

  it('should handle non-conventional commits', async () => {
    const mockGitOutput = ['Add new feature', 'Fix bug in login', 'Merge pull request #123', 'v1.0.0'].join(
      '---COMMIT_DELIMITER---',
    );

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('changed');
    expect(entries[1].type).toBe('changed');
    expect(entries.map((e) => e.description)).toContain('Add new feature');
    expect(entries.map((e) => e.description)).toContain('Fix bug in login');
  });

  it('should drop version-sync / release-bump bookkeeping subjects', async () => {
    const mockGitOutput = [
      'Update version to 0.2.0',
      'Update version to 1.2.3 (wdio_flutter)',
      'update package versions across multiple packages',
      'Add real feature',
      'update version handling in the parser',
    ].join('---COMMIT_DELIMITER---');

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], gitWithLog(mockGitOutput));

    // The three version-sync subjects never become entries; the real change and the false-positive
    // guard ("update version handling …") both survive.
    expect(entries.map((e) => e.description)).toEqual(['Add real feature', 'update version handling in the parser']);
  });

  it('should handle errors when extracting commits', async () => {
    const git = createFakeGit();
    git.log = async () => {
      throw new Error('Git command failed');
    };

    const entries = await extractChangelogEntriesFromCommits('/test', RANGE, PRESET, ['.'], git);

    expect(entries).toEqual([]);
  });

  describe('extractAllChangelogEntriesWithHash', () => {
    it('should extract all changelog entries including repo-level commits', async () => {
      const mockGitOutput = [
        'abc123|||feat(core): add new feature',
        'def456|||chore(deps): bump actions/upload-artifact from 4 to 7',
      ].join('---COMMIT_DELIMITER---');

      const entries = await extractAllChangelogEntriesWithHash(
        '/test',
        RANGE,
        PRESET,
        createFakeGit({ commits: { '*': mockGitOutput } }),
      );

      expect(entries).toHaveLength(2);
      expect(entries[0].hash).toBe('abc123');
      expect(entries[1].hash).toBe('def456');
      expect(entries[1].entry.description).toBe('bump actions/upload-artifact from 4 to 7');
    });

    it('should not filter to the package path', async () => {
      const git = createFakeGit({ commits: { '*': 'abc123|||feat(core): add new feature' } });
      const logSpy = vi.spyOn(git, 'log');

      await extractAllChangelogEntriesWithHash('/test', RANGE, PRESET, git);

      const opts = logSpy.mock.calls[0]?.[0];
      expect(opts?.paths).toBeUndefined();
      expect(opts?.extraArgs).toEqual(['--no-merges']);
    });
  });
});

const gitWithLogs = (log: (opts: { range: string; paths?: string[]; extraArgs?: string[] }) => string): Git =>
  ({ log: async (opts: { range: string; paths?: string[]; extraArgs?: string[] }) => log(opts) }) as unknown as Git;

const commitLog = (...hashed: Array<[string, string]>): string =>
  hashed.map(([hash, message]) => `${hash}|||${message}${DELIMITER}`).join('');

describe('recordCommits', () => {
  it('should return the hashes of the commits that change the record file', async () => {
    const git = gitWithLogs(({ paths }) => (paths?.[0] === 'versions.json' ? 'aaa\nbbb\n' : ''));

    expect(await recordCommits('versions.json', '/repo', git)).toEqual(new Set(['aaa', 'bbb']));
  });
});

describe('uncountedMerges', () => {
  const merge = (hash: string, parents: string, subject: string) => `${hash}|||${parents}|||${subject}`;

  it('should report a merge whose subject calls for a bigger bump than the commits it merges', async () => {
    const git = gitWithLogs(({ range }) => {
      if (range === RANGE) {
        return merge('m1', 'p1 p2', 'feat: add thing');
      }
      return commitLog(['c1', 'fix: tidy']);
    });

    expect(await uncountedMerges('/repo', RANGE, PRESET, ['.'], git)).toEqual([
      { hash: 'm1', subject: 'feat: add thing' },
    ]);
  });

  it('should ignore a merge whose commits already carry its bump', async () => {
    const git = gitWithLogs(({ range }) =>
      range === RANGE ? merge('m1', 'p1 p2', 'fix: patch') : commitLog(['c1', 'fix: tidy']),
    );

    expect(await uncountedMerges('/repo', RANGE, PRESET, ['.'], git)).toEqual([]);
  });

  it('should ignore a merge whose subject calls for no bump', async () => {
    const git = gitWithLogs(({ range }) =>
      range === RANGE ? merge('m1', 'p1 p2', 'Merge branch x') : commitLog(['c1', 'fix: tidy']),
    );

    expect(await uncountedMerges('/repo', RANGE, PRESET, ['.'], git)).toEqual([]);
  });

  it('should ignore a merge that changes nothing under the paths', async () => {
    const git = gitWithLogs(({ range }) => (range === RANGE ? merge('m1', 'p1 p2', 'feat: x') : ''));

    expect(await uncountedMerges('/repo', RANGE, PRESET, ['.'], git)).toEqual([]);
  });
});

describe('extractRepoLevelChangelogEntries', () => {
  const git = gitWithLogs(({ paths }) => {
    if (!paths) {
      return commitLog(
        ['aaa111', 'feat: package change'],
        ['bbb222', 'fix: repo level'],
        ['ccc333', 'fix: shared change'],
      );
    }
    return paths[0] === 'packages/a' ? 'aaa111\n' : 'ccc333\n';
  });

  it('should return entries from commits outside every package, flagging the shared ones', async () => {
    const entries = await extractRepoLevelChangelogEntries('/repo', RANGE, PRESET, ['packages/a'], ['shared'], { git });

    expect(entries.map((e) => e.description)).toEqual(['repo level', 'shared change']);
    expect(entries.map((e) => e.sharedPackage)).toEqual([undefined, true]);
  });

  it('should skip commits the caller already counted', async () => {
    const entries = await extractRepoLevelChangelogEntries('/repo', RANGE, PRESET, ['packages/a'], ['shared'], {
      skip: new Set(['bbb222']),
      git,
    });

    expect(entries.map((e) => e.description)).toEqual(['shared change']);
  });

  it('should treat no package dirs as owning no commits', async () => {
    const entries = await extractRepoLevelChangelogEntries('/repo', RANGE, PRESET, [], [], { git });

    expect(entries).toHaveLength(3);
  });
});
