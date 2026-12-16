import { createFakeGit, type Git } from '@releasekit/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listGlobalTags, listPackageTags } from '../../../src/git/tagsAndBranches.js';
import { log } from '../../../src/utils/logging.js';

vi.mock('../../../src/utils/logging.js');

/** Tags newest-first, as `git tag --sort=-creatordate` returns them. */
const gitWithTags = (tags: string[]): Git => createFakeGit({ tags });

function gitThatFailsListTagsWith(message: string): Git {
  const git = createFakeGit();
  git.listTags = async () => {
    throw new Error(message);
  };
  return git;
}

describe('tagsAndBranches', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('listPackageTags', () => {
    it('should return matching package tags newest-first and an empty list when none match', async () => {
      const git = gitWithTags(['pkg@v1.1.0', 'pkg@v1.0.0', 'other@v9.9.9']);

      const result = await listPackageTags('pkg', 'v', { packageSpecificTags: true }, git);

      expect(result).toEqual(['pkg@v1.1.0', 'pkg@v1.0.0']);
    });

    it('should return an empty list when package-specific tags are disabled', async () => {
      const git = gitWithTags(['v1.0.0', 'v1.1.0']);

      const result = await listPackageTags('pkg', 'v', { packageSpecificTags: false }, git);

      expect(result).toEqual([]);
    });

    it.each([
      [
        '${packageName}-${prefix}${version}',
        'test-package',
        'v',
        ['test-package-v1.0.0', 'other-package-v1.2.0'],
        'test-package-v1.0.0',
      ],
      [
        '${prefix}${packageName}-${version}',
        'test-package',
        'v',
        ['vtest-package-1.0.0', 'vother-package-1.2.0'],
        'vtest-package-1.0.0',
      ],
      [
        '${packageName}-${version}',
        'test-package',
        undefined,
        ['test-package-1.0.0', 'other-package-1.2.0'],
        'test-package-1.0.0',
      ],
      [
        '${packageName}-${prefix}${version}',
        '@scope/test-package',
        'v',
        ['scope-test-package-v1.0.0', 'scope-other-package-v1.2.0'],
        'scope-test-package-v1.0.0',
      ],
      [
        '${packageName}-${prefix}${version}',
        '@scope/package-with.dots',
        'v',
        ['scope-package-with.dots-v1.0.0', 'scope-package-withxdots-v2.0.0'],
        'scope-package-with.dots-v1.0.0',
      ],
    ])('should match %s tags for %s', async (tagTemplate, name, prefix, tags, expected) => {
      const result = await listPackageTags(name, prefix, { packageSpecificTags: true, tagTemplate }, gitWithTags(tags));

      expect(result).toEqual([expected]);
    });
  });

  describe('listGlobalTags', () => {
    it('should return prefix-matching global tags newest-first, ignoring package and non-semver tags', async () => {
      const git = gitWithTags(['v1.2.0', 'v1.1.0', 'pkg@v1.0.0', 'release/v0.9.0', 'nightly']);

      const result = await listGlobalTags('v', git);

      expect(result).toEqual(['v1.2.0', 'v1.1.0']);
    });

    it('should match unprefixed semver tags when no prefix is given', async () => {
      const git = gitWithTags(['1.2.0', '1.0.0', 'v2.0.0']);

      const result = await listGlobalTags(undefined, git);

      expect(result).toEqual(['1.2.0', '1.0.0']);
    });

    it('should return an empty list when listing tags fails', async () => {
      const git = gitThatFailsListTagsWith('boom');

      const result = await listGlobalTags('v', git);

      expect(result).toEqual([]);
      expect(log).toHaveBeenCalledWith('Failed to list global tags: boom', 'error');
    });
  });
});
