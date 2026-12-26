import { createFakeForge, type FakeForge, type PullRequestDetails } from '@releasekit/forge';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type GateOptions, runGate as gate } from '../../src/gate/gate.js';
import type { TriggerResolution } from '../../src/release-trigger.js';

const mockLoadReleaseKitConfig = vi.fn();
const mockMergedPRs = vi.fn();
const mockFetchPRLabels = vi.fn();
const mockPostOrUpdateComment = vi.fn();

vi.mock('@releasekit/config', () => ({
  loadConfig: (...args: unknown[]) => mockLoadReleaseKitConfig(...args),
  shouldProcessPackage: () => true,
  filterPackagesByConfig: () => [],
}));

vi.mock('@releasekit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@releasekit/core')>();
  return {
    ...actual,
    shouldProcessPackage: () => true,
  };
});

vi.mock('../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/github.js')>()),
  fetchPRLabels: (...args: unknown[]) => mockFetchPRLabels(...args),
  postOrUpdateComment: (...args: unknown[]) => mockPostOrUpdateComment(...args),
}));

let headMessage: string;
vi.mock('../../src/git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/git.js')>()),
  headSkipPattern: async (_dir: string, patterns: string[] = []) => patterns.find((p) => headMessage.includes(p)),
  tagAfter: vi.fn().mockResolvedValue(null),
}));

describe('Gate', () => {
  let forge: FakeForge;

  beforeEach(() => {
    vi.clearAllMocks();

    forge = createFakeForge();
    headMessage = 'feat: some feature\n';
    // The triggering commit is a PR's merge, not a direct push.
    mockMergedPRs.mockResolvedValue([1]);
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
          graduate: 'release:graduate',
          prerelease: 'channel:prerelease',
          skip: 'release:skip',
          immediate: 'release:immediate',
        },
      },
    });
  });

  function runGate(opts: Partial<GateOptions> = {}, resolution?: TriggerResolution) {
    return gate(
      { projectDir: '/test', ...opts },
      resolution ?? {
        trigger: {
          forge,
          pushedSha: 'abc123',
          releaseSha: 'abc123',
          manual: false,
          mergedPRs: () => mockMergedPRs(),
        },
      },
    );
  }

  it('should return shouldRelease: true when bump:minor label present (label trigger mode)', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:minor']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
    expect(result.bump).toBe('minor');
    expect(result.prNumbers).toEqual([123]);
    expect(result.labels).toContain('bump:minor');
  });

  it('should return shouldRelease: true when no release labels present (commit trigger mode)', async () => {
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'commit',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
          skip: 'release:skip',
          immediate: 'release:immediate',
        },
      },
    });
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['feat: something']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
  });

  it('should return shouldRelease: false when no bump/release labels present (label trigger mode)', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['enhancement']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(false);
    expect(result.reason).toContain('No release labels found');
  });

  it('should return shouldRelease: false when release:skip label present (commit trigger mode)', async () => {
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'commit',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
          skip: 'release:skip',
          immediate: 'release:immediate',
        },
      },
    });
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['release:skip']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(false);
    expect(result.reason).toContain('release:skip');
  });

  it('should return shouldRelease: false and not notify when only release:skip label (label trigger mode)', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['release:skip']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(false);
    expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
  });

  it('should return blocked: true when bump:major + bump:minor conflict', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:major', 'bump:minor']);

    const result = await runGate();

    expect(result.blocked).toBe(true);
    expect(result.shouldRelease).toBe(false);
  });

  it('should return blocked: true when channel:prerelease + release:graduate conflict', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['channel:prerelease', 'release:graduate']);

    const result = await runGate();

    expect(result.blocked).toBe(true);
    expect(result.shouldRelease).toBe(false);
  });

  it('should resolve bump from bump:major label', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:major']);

    const result = await runGate();

    expect(result.bump).toBe('major');
  });

  it('should resolve bump from bump:patch label', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:patch']);

    const result = await runGate();

    expect(result.bump).toBe('patch');
  });

  it('should return bump undefined when only release:graduate label', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['release:graduate']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
    expect(result.bump).toBeUndefined();
    expect(result.stable).toBe(true);
  });

  it('should return stable: false when only bump:patch label', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:patch']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
    expect(result.bump).toBe('patch');
    expect(result.stable).toBe(false);
  });

  it('should return stable: true when bump:patch and release:graduate labels present (stable takes precedence over bump)', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:patch', 'release:graduate']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
    // release:graduate auto-detects the bump from commits.
    expect(result.bump).toBeUndefined();
    expect(result.stable).toBe(true);
  });

  it('should return stable: false when release:graduate and channel:prerelease conflict', async () => {
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['release:graduate', 'channel:prerelease']);

    const result = await runGate();

    expect(result.blocked).toBe(true);
    expect(result.stable).toBe(false);
  });

  it('should resolve scope via --scope flag', async () => {
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
        },
        scopeLabels: {
          'scope:electron': '@wdio/electron-*',
          'scope:tauri': '@wdio/tauri-*',
        },
      },
    });
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:minor']);

    const result = await runGate({ scope: 'electron' });

    expect(result.scope).toBe('electron');
    expect(result.target).toBe('@wdio/electron-*');
  });

  it('should resolve scope from PR scope labels when no --scope flag', async () => {
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
        },
        scopeLabels: {
          'scope:electron': '@wdio/electron-*',
        },
      },
    });
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:minor', 'scope:electron']);

    const result = await runGate();

    expect(result.scope).toBe('electron');
    expect(result.target).toBe('@wdio/electron-*');
  });

  it('should return shouldRelease: false when HEAD commit matches skipPatterns', async () => {
    headMessage = 'chore: release v1.0.0 [skip ci]\n';
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
        },
      },
      release: {
        ci: {
          skipPatterns: ['chore: release', '[skip ci]'],
        },
      },
    });
    mockMergedPRs.mockResolvedValue([123]);
    mockFetchPRLabels.mockResolvedValue(['bump:minor']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(false);
    expect(result.reason).toContain('skip pattern');
  });

  describe('standing-pr strategy (immediate-release evaluator)', () => {
    function standingPrConfig(extra: Record<string, unknown> = {}) {
      return {
        ci: {
          releaseStrategy: 'standing-pr',
          releaseTrigger: 'label',
          labels: {
            major: 'bump:major',
            minor: 'bump:minor',
            patch: 'bump:patch',
            graduate: 'release:graduate',
            prerelease: 'channel:prerelease',
            skip: 'release:skip',
            immediate: 'release:immediate',
          },
          ...extra,
        },
      };
    }

    it('should stay neutral for a merged PR without the immediate label', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['bump:minor']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(false);
      expect(result.blocked).toBeUndefined();
      expect(result.reason).toContain('standing release PR');
      // Neutral PRs must not get the "didn't trigger a release" nag comment.
      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });

    it('should not treat conflicting bump labels as blocking without the immediate label', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['bump:major', 'bump:minor']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(false);
      expect(result.blocked).toBeUndefined();
      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });

    it('should release with resolved bump and scope when the immediate label is present', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig({ scopeLabels: { 'scope:tauri': '@wdio/tauri-*' } }));
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['release:immediate', 'bump:minor', 'scope:tauri']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(true);
      expect(result.bump).toBe('minor');
      expect(result.scope).toBe('tauri');
      expect(result.target).toBe('@wdio/tauri-*');
    });

    it('should release on the immediate label alone in label trigger mode, leaving the bump to commits', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['release:immediate']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(true);
      expect(result.bump).toBeUndefined();
      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });

    it('should block on conflicting bump labels when the immediate label is present', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['release:immediate', 'bump:major', 'bump:minor']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(false);
      expect(result.blocked).toBe(true);
    });

    it('should stay neutral for a feeder PR in commit trigger mode', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig({ releaseTrigger: 'commit' }));
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['enhancement']);

      const result = await runGate();

      // Commit mode releases every merge, so a feeder PR slipping through here would direct-release on every push.
      expect(result.shouldRelease).toBe(false);
      expect(result.reason).toContain('standing release PR');
      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });

    it('should release on the immediate label alone in commit trigger mode (no bump label required)', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig({ releaseTrigger: 'commit' }));
      mockMergedPRs.mockResolvedValue([123]);
      mockFetchPRLabels.mockResolvedValue(['release:immediate']);

      const result = await runGate();

      expect(result.shouldRelease).toBe(true);
    });

    describe('the merged standing PR carrying the immediate label', () => {
      function seedPRs(prs: Record<number, PullRequestDetails>) {
        forge = createFakeForge({ pullRequests: prs });
        mockFetchPRLabels.mockImplementation(async (_forge: unknown, prNumber: number) => prs[prNumber]?.labels ?? []);
      }

      it('should not release it or post a notify comment', async () => {
        mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
        mockMergedPRs.mockResolvedValue([42]);
        seedPRs({ 42: { body: '', labels: ['release:immediate', 'bump:minor'], headRef: 'release/next' } });

        const result = await runGate();

        expect(result.shouldRelease).toBe(false);
        expect(result.blocked).toBeUndefined();
        expect(result.reason).toBe(
          "PR #42 is the standing release PR, which publishes from its manifest; release:immediate doesn't apply to it",
        );
        expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
      });

      it('should recognise the standing PR by ci.standingPr.branch', async () => {
        mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig({ standingPr: { branch: 'releases/queue' } }));
        mockMergedPRs.mockResolvedValue([42]);
        seedPRs({ 42: { body: '', labels: ['release:immediate', 'bump:minor'], headRef: 'releases/queue' } });

        const result = await runGate();

        expect(result.shouldRelease).toBe(false);
        expect(result.reason).toContain('is the standing release PR');
      });

      it('should still release a feeder PR carrying the immediate label on the same commit', async () => {
        mockLoadReleaseKitConfig.mockReturnValue(standingPrConfig());
        mockMergedPRs.mockResolvedValue([43, 42]);
        seedPRs({
          42: { body: '', labels: ['release:immediate', 'bump:minor'], headRef: 'release/next' },
          43: { body: '', labels: ['release:immediate', 'bump:patch'], headRef: 'fix/urgent' },
        });

        const result = await runGate();

        expect(result.shouldRelease).toBe(true);
        expect(result.bump).toBe('patch');
        expect(result.evaluations.find((e) => e.prNumber === 42)?.shouldRelease).toBe(false);
      });
    });
  });

  it('should return shouldRelease: false with reason when no GitHub context', async () => {
    const result = await runGate({}, { missing: 'context' });

    expect(result.shouldRelease).toBe(false);
    expect(result.reason).toContain('No GitHub context');
  });

  it('should return shouldRelease: false with reason when no GITHUB_TOKEN', async () => {
    const result = await runGate({}, { missing: 'token' });

    expect(result.shouldRelease).toBe(false);
    expect(result.reason).toContain('No GITHUB_TOKEN');
  });

  it('should populate prNumbers from merged PRs', async () => {
    mockMergedPRs.mockResolvedValue([123, 456]);
    mockFetchPRLabels.mockResolvedValue(['bump:minor']);

    const result = await runGate();

    expect(result.prNumbers).toEqual([123, 456]);
  });

  it('should return only the winning PR labels (no cross-PR union)', async () => {
    mockLoadReleaseKitConfig.mockReturnValue({
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
          graduate: 'release:graduate',
          prerelease: 'channel:prerelease',
          skip: 'release:skip',
          immediate: 'release:immediate',
        },
        scopeLabels: {
          'scope:electron': '@wdio/electron-*',
        },
      },
    });
    // git-log order is newest-first, so 123 is the newer PR.
    mockMergedPRs.mockResolvedValue([123, 456]);
    mockFetchPRLabels.mockResolvedValueOnce(['bump:minor', 'scope:electron']).mockResolvedValueOnce(['enhancement']);

    const result = await runGate();

    expect(result.shouldRelease).toBe(true);
    expect(result.labels).toContain('bump:minor');
    expect(result.labels).toContain('scope:electron');
    expect(result.labels).not.toContain('enhancement');
  });

  describe('per-PR evaluation — wdio-desktop-mobile #225 + #224 regression', () => {
    // #225 (`channel:prerelease` & `scope:tauri`, no bump:*) must block; #224, merged later with `bump:minor` &
    // `scope:utils`, must release alone rather than unioning into `preminor`.
    const fullConfig = {
      ci: {
        releaseTrigger: 'label',
        labels: {
          major: 'bump:major',
          minor: 'bump:minor',
          patch: 'bump:patch',
          graduate: 'release:graduate',
          prerelease: 'channel:prerelease',
          skip: 'release:skip',
          immediate: 'release:immediate',
        },
        scopeLabels: {
          'scope:utils': '@wdio/native-utils',
          'scope:tauri': '@wdio/tauri-*',
        },
      },
    };

    it('should not produce preminor from a prerelease-only PR on the same commit', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(fullConfig);
      // #224 (winner) before #225 (insufficient).
      mockMergedPRs.mockResolvedValue([224, 225]);
      mockFetchPRLabels
        .mockResolvedValueOnce(['bump:minor', 'scope:utils']) // #224
        .mockResolvedValueOnce(['channel:prerelease', 'scope:tauri']); // #225

      const result = await runGate({ notify: false });

      expect(result.shouldRelease).toBe(true);
      expect(result.bump).toBe('minor');
      expect(result.bump).not.toBe('preminor');
      expect(result.target).toBe('@wdio/native-utils');
      expect(result.scope).toBe('utils');
      expect(result.labels).not.toContain('channel:prerelease');
      expect(result.labels).not.toContain('scope:tauri');
    });

    it('should expose per-PR evaluations for both PRs', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(fullConfig);
      mockMergedPRs.mockResolvedValue([224, 225]);
      mockFetchPRLabels
        .mockResolvedValueOnce(['bump:minor', 'scope:utils'])
        .mockResolvedValueOnce(['channel:prerelease', 'scope:tauri']);

      const result = await runGate({ notify: false });

      expect(result.evaluations).toHaveLength(2);
      const winning = result.evaluations?.find((e) => e.prNumber === 224);
      const skipped = result.evaluations?.find((e) => e.prNumber === 225);
      expect(winning?.shouldRelease).toBe(true);
      expect(skipped?.shouldRelease).toBe(false);
      expect(skipped?.reason).toContain('channel:prerelease');
      expect(skipped?.hasReleaseIntent).toBe(true);
    });

    it('should post a notify comment on the prerelease-only PR but not the winner', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(fullConfig);
      mockMergedPRs.mockResolvedValue([224, 225]);
      mockFetchPRLabels
        .mockResolvedValueOnce(['bump:minor', 'scope:utils'])
        .mockResolvedValueOnce(['channel:prerelease', 'scope:tauri']);

      await runGate(); // notify defaults to true

      expect(mockPostOrUpdateComment).toHaveBeenCalledTimes(1);
      const [, prNumber, body, marker] = mockPostOrUpdateComment.mock.calls[0];
      expect(prNumber).toBe(225);
      expect(body).toContain('did not trigger a release');
      expect(body).toContain('channel:prerelease');
      expect(marker).toBe('<!-- releasekit-gate-notify -->');
    });

    it('should not post notify when notify=false', async () => {
      mockLoadReleaseKitConfig.mockReturnValue(fullConfig);
      mockMergedPRs.mockResolvedValue([224, 225]);
      mockFetchPRLabels
        .mockResolvedValueOnce(['bump:minor', 'scope:utils'])
        .mockResolvedValueOnce(['channel:prerelease', 'scope:tauri']);

      await runGate({ notify: false });

      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });
  });

  describe('notify — silence on PRs without release intent', () => {
    it('should not post notify when a PR has only unrelated labels', async () => {
      mockMergedPRs.mockResolvedValue([1, 2]);
      mockFetchPRLabels
        .mockResolvedValueOnce(['bump:minor']) // #1: winner
        .mockResolvedValueOnce(['enhancement', 'documentation']); // #2: no release intent

      await runGate();

      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });

    it('should post notify on a single PR with conflicting bump labels', async () => {
      mockMergedPRs.mockResolvedValue([42]);
      mockFetchPRLabels.mockResolvedValueOnce(['bump:major', 'bump:minor']);

      const result = await runGate();

      expect(result.blocked).toBe(true);
      expect(mockPostOrUpdateComment).toHaveBeenCalledTimes(1);
      const [, prNumber, body] = mockPostOrUpdateComment.mock.calls[0];
      expect(prNumber).toBe(42);
      expect(body).toContain('conflicting');
      expect(body).toContain('bump:major');
      expect(body).toContain('bump:minor');
    });

    it('should not post notify on commit-mode release:skip (intentional skip, not user error)', async () => {
      mockLoadReleaseKitConfig.mockReturnValue({
        ci: {
          releaseTrigger: 'commit',
          labels: {
            major: 'bump:major',
            minor: 'bump:minor',
            patch: 'bump:patch',
            graduate: 'release:graduate',
            prerelease: 'channel:prerelease',
            skip: 'release:skip',
            immediate: 'release:immediate',
          },
        },
      });
      mockMergedPRs.mockResolvedValue([1]);
      mockFetchPRLabels.mockResolvedValueOnce(['release:skip']);

      await runGate();

      expect(mockPostOrUpdateComment).not.toHaveBeenCalled();
    });
  });
});
