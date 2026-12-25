import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeForge, type FakeForge } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRLookupError } from '../../src/github.js';
import { resolveReleaseTrigger } from '../../src/release-trigger.js';

let forge: FakeForge;
vi.mock('../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/github.js')>()),
  forgeFor: () => forge,
}));

describe('resolveReleaseTrigger', () => {
  beforeEach(() => {
    forge = createFakeForge({
      pullRequestsForCommit: {
        pushed: [
          { number: 7, mergedAt: '2026-01-01T00:00:00Z' },
          { number: 8, mergedAt: null },
        ],
        tested: [{ number: 6, mergedAt: '2026-01-01T00:00:00Z' }],
      },
    });
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    vi.stubEnv('GITHUB_SHA', 'pushed');
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.stubEnv('GITHUB_EVENT_NAME', 'push');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['GITHUB_REPOSITORY', 'context'],
    ['GITHUB_TOKEN', 'token'],
  ])('should say what is missing without %s', (name, missing) => {
    vi.stubEnv(name, undefined);

    expect(resolveReleaseTrigger()).toEqual({ missing });
  });

  it("should look the pushed commit's merged PRs up once", async () => {
    const lookup = vi.spyOn(forge, 'listPullRequestsForCommit');
    const { trigger } = resolveReleaseTrigger();

    expect(await trigger?.mergedPRs()).toEqual([7]);
    expect(await trigger?.mergedPRs()).toEqual([7]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(trigger).toMatchObject({ pushedSha: 'pushed', releaseSha: 'pushed', manual: false });
  });

  it('should release the commit a workflow_run tested', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-trigger-'));
    try {
      const event = join(dir, 'event.json');
      writeFileSync(event, JSON.stringify({ workflow_run: { head_sha: 'tested' } }));
      vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_run');
      vi.stubEnv('GITHUB_EVENT_PATH', event);

      const { trigger } = resolveReleaseTrigger();

      expect(trigger).toMatchObject({ pushedSha: 'pushed', testedSha: 'tested', releaseSha: 'tested' });
      expect(await trigger?.mergedPRs()).toEqual([6]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('should mark a workflow_dispatch as manual', () => {
    vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch');

    expect(resolveReleaseTrigger().trigger?.manual).toBe(true);
  });

  it('should tell a failed lookup from finding no PRs', async () => {
    vi.spyOn(forge, 'listPullRequestsForCommit').mockRejectedValue(new Error('403'));

    await expect(resolveReleaseTrigger().trigger?.mergedPRs()).rejects.toThrow(PRLookupError);
  });
});
