import { createFakeGit, type FakeGit, type FakeGitSeed } from '@releasekit/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultConfig } from '../../src/config.js';
import { PublishError } from '../../src/errors/index.js';
import { createReleaseRepo } from '../../src/release-repo.js';
import type { GitConfig } from '../../src/types.js';

vi.mock('../../src/utils/auth.js', () => ({
  detectGitPushMethod: vi.fn().mockResolvedValue('https'),
}));

let git: FakeGit;

function repoFor(seed: FakeGitSeed = {}, config: Partial<GitConfig> = {}, dryRun = false) {
  git = createFakeGit({ currentBranch: 'main', headSha: 'abc123', ...seed });
  return createReleaseRepo({ gitConfig: { ...getDefaultConfig().git, ...config }, cwd: '/repo', dryRun, git });
}

async function thrown(promise: Promise<unknown>): Promise<PublishError> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(PublishError);
  return error as PublishError;
}

async function createTags(repo: ReturnType<typeof repoFor>, tags: string[]): Promise<string[]> {
  const recorded: string[] = [];
  await repo.createTags(tags, (tag) => recorded.push(tag));
  return recorded;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('release repo', () => {
  beforeEach(async () => {
    const { detectGitPushMethod } = await import('../../src/utils/auth.js');
    vi.mocked(detectGitPushMethod).mockResolvedValue('https');
  });

  describe('push target', () => {
    it('should push to the remote URL carrying the httpsTokenEnv token for a GitHub HTTPS remote', async () => {
      vi.stubEnv('RK_PUSH_TOKEN', 'secret');
      const repo = repoFor(
        { remoteUrls: { origin: 'https://github.com/org/repo.git' } },
        { httpsTokenEnv: 'RK_PUSH_TOKEN' },
      );

      await repo.pushTag('v1.0.0');

      expect(git.pushed).toEqual([
        expect.objectContaining({
          remote: 'https://x-access-token:secret@github.com/org/repo.git',
          ref: 'refs/tags/v1.0.0',
        }),
      ]);
    });

    it.each([
      ['no httpsTokenEnv is configured', {}, 'https://github.com/org/repo.git'],
      ['the remote is not on GitHub', { httpsTokenEnv: 'RK_PUSH_TOKEN' }, 'https://gitlab.example.com/org/repo.git'],
    ])('should push to the remote by name when %s', async (_label, config, url) => {
      vi.stubEnv('RK_PUSH_TOKEN', 'secret');
      const repo = repoFor({ remoteUrls: { origin: url } }, config);

      await repo.pushTag('v1.0.0');

      expect(git.pushed).toEqual([expect.objectContaining({ remote: 'origin', ref: 'refs/tags/v1.0.0' })]);
    });

    it('should resolve the target once a run', async () => {
      vi.stubEnv('RK_PUSH_TOKEN', 'secret');
      const repo = repoFor(
        {
          remoteUrls: { origin: 'https://github.com/org/repo.git' },
          remoteTags: { 'https://x-access-token:secret@github.com/org/repo.git': {} },
        },
        { httpsTokenEnv: 'RK_PUSH_TOKEN' },
      );
      const remoteUrl = vi.spyOn(git, 'remoteUrl');

      await createTags(repo, ['v1.0.0']);
      await repo.pushBranch();
      await repo.pushTag('v1.0.0');

      expect(remoteUrl).toHaveBeenCalledOnce();
    });
  });

  describe('branch', () => {
    it('should push the current branch when none is configured, resolving it once', async () => {
      const repo = repoFor({ currentBranch: 'feature/my-branch' });
      const currentBranch = vi.spyOn(git, 'currentBranch');

      expect(await repo.pushBranch()).toBe('feature/my-branch');
      await repo.pushBranch();

      expect(git.pushed[0]).toEqual(expect.objectContaining({ remote: 'origin', ref: 'feature/my-branch' }));
      expect(currentBranch).toHaveBeenCalledOnce();
    });

    it('should push the configured branch without reading the current one', async () => {
      const repo = repoFor({ currentBranch: 'HEAD' }, { branch: 'release/v2' });
      const currentBranch = vi.spyOn(git, 'currentBranch');

      expect(await repo.pushBranch()).toBe('release/v2');
      expect(currentBranch).not.toHaveBeenCalled();
    });

    it('should refuse a detached HEAD with a push error naming the fix', async () => {
      const repo = repoFor({ currentBranch: 'HEAD' });

      const error = await thrown(repo.pushBranch());

      expect(error.code).toBe('GIT_PUSH_ERROR');
      expect(error.message).toMatch(/detached HEAD state\. Set git\.branch/);
      expect(git.pushed).toEqual([]);
    });
  });

  describe('pushes', () => {
    it('should wrap a rejected push as GIT_PUSH_ERROR', async () => {
      const repo = repoFor();
      vi.spyOn(git, 'push').mockRejectedValue(new Error('remote: error: GH013: rule violations'));

      const error = await thrown(repo.pushBranch());

      expect(error.code).toBe('GIT_PUSH_ERROR');
      expect(error.message).toContain('GH013');
    });

    it('should push nothing in a dry run', async () => {
      const repo = repoFor({}, {}, true);

      await repo.pushBranch();
      await repo.pushTag('v1.0.0');

      expect(git.pushed).toEqual([]);
    });
  });

  describe('tags', () => {
    it('should tag HEAD, recording each tag', async () => {
      const repo = repoFor({ remoteTags: { origin: {} } });

      expect(await createTags(repo, ['v1.2.3', '@scope/pkg@v1.2.3'])).toEqual(['v1.2.3', '@scope/pkg@v1.2.3']);
      expect(git.tagged).toEqual([
        { name: 'v1.2.3', message: 'Release v1.2.3' },
        { name: '@scope/pkg@v1.2.3', message: 'Release @scope/pkg@v1.2.3' },
      ]);
    });

    it('should keep a tag already at HEAD and still record it', async () => {
      const repo = repoFor({ existingRefs: ['refs/tags/v1.2.3'], commits: { 'v1.2.3': 'abc123\n' } });

      expect(await createTags(repo, ['v1.2.3', 'v2.0.0'])).toEqual(['v1.2.3', 'v2.0.0']);
      expect(git.tagged).toEqual([{ name: 'v2.0.0', message: 'Release v2.0.0' }]);
    });

    it("should replace a local tag at another commit that the remote doesn't have", async () => {
      const repo = repoFor({
        existingRefs: ['refs/tags/v1.2.3'],
        commits: { 'v1.2.3': 'othersha\n' },
        remoteTags: { origin: {} },
      });

      await createTags(repo, ['v1.2.3']);

      expect(git.tagged).toEqual([{ name: 'v1.2.3', message: 'Release v1.2.3', force: true }]);
    });

    it("should refuse a local tag at another commit when pushes are off, so the remote's tags aren't read", async () => {
      const repo = repoFor(
        { existingRefs: ['refs/tags/v1.2.3'], commits: { 'v1.2.3': 'othersha\n' } },
        { push: false },
      );
      const remoteTags = vi.spyOn(git, 'remoteTags');

      const error = await thrown(createTags(repo, ['v1.2.3']));

      expect(error.code).toBe('GIT_TAG_ERROR');
      expect(error.message).toMatch(/already exists at a different commit/);
      expect(remoteTags).not.toHaveBeenCalled();
    });

    it('should refuse, tagging nothing, when the remote has a tag at another commit', async () => {
      vi.stubEnv('RK_PUSH_TOKEN', 'secret');
      const repo = repoFor(
        {
          remoteUrls: { origin: 'https://github.com/org/repo.git' },
          remoteTags: { 'https://x-access-token:secret@github.com/org/repo.git': { 'v1.2.3': 'othersha' } },
        },
        { httpsTokenEnv: 'RK_PUSH_TOKEN' },
      );

      const error = await thrown(createTags(repo, ['v2.0.0', 'v1.2.3']));

      expect(error.code).toBe('GIT_TAG_EXISTS');
      expect(error.message).toContain(
        'Tag v1.2.3 already exists on origin at a different commit (othersha) than HEAD (abc123)',
      );
      expect(git.tagged).toEqual([]);
    });

    it('should fail as GIT_TAG_ERROR when it cannot list the remote tags', async () => {
      const repo = repoFor();
      vi.spyOn(git, 'remoteTags').mockRejectedValue(new Error('could not read from remote'));

      const error = await thrown(createTags(repo, ['v1.2.3']));

      expect(error.code).toBe('GIT_TAG_ERROR');
      expect(error.message).toContain("Couldn't list the tags on origin: could not read from remote");
    });

    it('should fail when a tag cannot be created, recording only the tags before it', async () => {
      const repo = repoFor({ remoteTags: { origin: {} } });
      vi.spyOn(git, 'tag').mockImplementation(async (name) => {
        if (name === 'v2.0.0') {
          throw new Error('cannot lock ref');
        }
      });
      const recorded: string[] = [];

      const error = await thrown(repo.createTags(['v1.2.3', 'v2.0.0'], (tag) => recorded.push(tag)));

      expect(error.code).toBe('GIT_TAG_ERROR');
      expect(error.message).toContain('Failed to create tag v2.0.0: cannot lock ref');
      expect(recorded).toEqual(['v1.2.3']);
    });

    it('should read HEAD once, and nothing in a dry run', async () => {
      const repo = repoFor({ remoteTags: { origin: {} } });
      const headSha = vi.spyOn(git, 'headSha');
      expect(await repo.head()).toBe('abc123');
      await createTags(repo, ['v1.2.3']);
      expect(headSha).toHaveBeenCalledOnce();

      const dry = repoFor({}, {}, true);
      const dryHead = vi.spyOn(git, 'headSha');
      expect(await createTags(dry, ['v1.2.3'])).toEqual(['v1.2.3']);
      expect(dryHead).not.toHaveBeenCalled();
      expect(git.tagged).toEqual([]);
    });
  });
});
