import { createHash } from 'node:crypto';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Package } from '@manypkg/get-packages';
import type { CIConfig } from '@releasekit/config';
import type { VersionChangelogEntry, VersionPackageChangelog, VersionPackageUpdate } from '@releasekit/core';
import { matchesPackageTarget } from '@releasekit/core';
import { createFakeForge, type FakeForge, type FakeForgeSeed } from '@releasekit/forge';
import { FakeGit, type FakeGitSeed, type GitLogOptions } from '@releasekit/git';
import { createPublishError, PipelineError, PublishErrorCode } from '@releasekit/publish';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FAILURE_MARKER, renderFailureReport, renderResolvedReport } from '../../src/failure-report/failure-report.js';
import { detectUnresolvedFailure } from '../../src/failure-report/post.js';
import { extractNotesRegions, renderNotesRegion } from '../../src/standing-pr/notes-region.js';
import type { StandingPRManifest } from '../../src/standing-pr/standing-pr.js';
import {
  fetchStandingPRSnapshot,
  findLatestMergedStandingPR,
  parseManifest,
  publishFromManifest,
  resolveStandingRelease,
  runStandingPRMerge,
  runStandingPRPublish,
  runStandingPRUpdate,
  STANDING_PR_BODY_CAP,
  serializeManifest,
} from '../../src/standing-pr/standing-pr.js';
import type { ReleaseOptions } from '../../src/types.js';

class ControllableGit extends FakeGit {
  /** The last value sticks once drained, so a test can vary the HEAD subject across the two guard calls. */
  subjects: string[] = [];

  override async log(opts: GitLogOptions): Promise<string> {
    if (opts.format === '%s') {
      // getHeadCommitMessage: the HEAD subject the skip-pattern guards key on.
      return this.subjects.length > 1 ? (this.subjects.shift() ?? '') : (this.subjects[0] ?? '');
    }
    if (opts.format === '%H') {
      // getUpstreamSha: origin's tip is HEAD.
      return `${await this.headSha(opts.cwd)}\n`;
    }
    return super.log(opts);
  }
}

let fakeGit: ControllableGit;
vi.mock('@releasekit/git', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@releasekit/git')>();
  return { ...actual, createGitCli: () => fakeGit };
});

function setupGit(
  seed: {
    headSha?: string;
    subject?: string;
    remoteBranches?: Record<string, string[]>;
    ancestors?: FakeGitSeed['ancestors'];
    status?: string;
    files?: FakeGitSeed['files'];
    remoteTags?: FakeGitSeed['remoteTags'];
    commits?: FakeGitSeed['commits'];
  } = {},
) {
  fakeGit = new ControllableGit({
    headSha: seed.headSha ?? 'abc123',
    remoteBranches: seed.remoteBranches,
    status: seed.status,
    files: seed.files,
    remoteTags: seed.remoteTags,
    commits: seed.commits,
    // Default to "is an ancestor" so the manifest baseSha ancestry guard passes on the common publish path.
    ancestors: seed.ancestors ?? (() => true),
  });
  fakeGit.subjects = [seed.subject ?? 'feat: some feature'];
  return fakeGit;
}

/** `deleteReleaseBranch` pushes a `:<branch>` delete refspec. */
function branchDeletePushes() {
  return fakeGit.pushed.filter((p) => p.ref?.startsWith(':'));
}

const MERGED_HEAD = 'a'.repeat(40);

vi.mock('node:fs', () => {
  const fs = { readFileSync: vi.fn(), existsSync: vi.fn(), mkdirSync: vi.fn(), writeFileSync: vi.fn() };
  return { default: fs, ...fs };
});

vi.mock('@releasekit/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/config')>()),
  loadCIConfig: vi.fn(),
  loadConfig: vi.fn().mockReturnValue({
    ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true } },
    git: { branch: 'main' },
    release: { ci: { skipPatterns: ['chore: release '] } },
  }),
  runFormatCommand: vi.fn(),
}));

// The publish path validates the manifest against the merged tree, where each package sits in
// `/test/packages/<name>` and its manifests carry the version set here.
let mergedVersions: Record<string, string> = {};
const workspacePackage = (name: string, version = '1.0.0') =>
  ({ dir: `/test/packages/${name}`, packageJson: { name, version } }) as Package;
let workspacePackages: Package[] = [];
vi.mock('@releasekit/version', async () => {
  const { buildWorkspaceGraph } = await vi.importActual<typeof import('@releasekit/version')>('@releasekit/version');
  return {
    buildWorkspaceGraph,
    loadWorkspace: () => {
      const releasable =
        workspacePackages.length > 0
          ? workspacePackages
          : Object.entries(mergedVersions).map(([name, version]) => workspacePackage(name, version));
      return { root: '/test', discovered: releasable, candidates: releasable, releasable };
    },
    readManifestVersion: (file: string, content?: string) => {
      if (content !== undefined) {
        return JSON.parse(content).version;
      }
      if (path.basename(file) !== 'package.json') {
        throw new Error(`${file} is not a package.json, Cargo.toml or pubspec.yaml`);
      }
      return mergedVersions[path.relative('/test/packages', path.dirname(file))];
    },
  };
});

vi.mock('../../src/steps.js', () => ({
  runVersionStep: vi.fn(),
  runNotesStep: vi.fn(),
  runPublishStep: vi.fn(),
}));

vi.mock('../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/github.js')>()),
  forgeFor: vi.fn(),
}));

vi.mock('../../src/preview/stale.js', () => ({
  markFeederPreviewsStale: vi.fn(),
}));

function createMockVersionOutput(
  updates: Pick<VersionPackageUpdate, 'packageName' | 'newVersion' | 'role' | 'prerequisiteOf'>[] = [],
) {
  return {
    dryRun: false,
    updates: updates.map((u) => ({ ...u, filePath: `packages/${u.packageName}/package.json` })),
    changelogs: [],
    tags: updates.map((u) => `${u.packageName}@v${u.newVersion}`),
    commitMessage: `chore: release ${updates.map((u) => u.packageName).join(', ')}`,
    sharedEntries: [],
  };
}

function withPackageChangelogs<T extends ReturnType<typeof createMockVersionOutput>>(versionOutput: T) {
  return {
    ...versionOutput,
    changelogs: versionOutput.updates.map((u) => ({
      packageName: u.packageName,
      version: u.newVersion,
      previousVersion: null,
      revisionRange: 'HEAD',
      repoUrl: null,
      entries: [],
    })),
  };
}

const MANIFEST_MARKER = '<!-- releasekit-manifest -->';

/** A manifest comment carrying `manifest` verbatim, for payloads that aren't a valid StandingPRManifest. */
function rawManifestComment(manifest: unknown): string {
  return `${MANIFEST_MARKER}\n<!-- base64 ${Buffer.from(JSON.stringify(manifest)).toString('base64')} -->`;
}

function decodeManifestComment(body: string) {
  const encoded = /<!-- gzip-base64 (\S+) -->/.exec(body)?.[1] ?? '';
  return JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString('utf-8'));
}

const MERGE_HINT = '> Merge this PR to publish. The release will be triggered automatically.';

function twoPackageOutput() {
  return withPackageChangelogs(
    createMockVersionOutput([
      { packageName: '@scope/a', newVersion: '1.0.0' },
      { packageName: '@scope/b', newVersion: '2.0.0' },
    ]),
  );
}

/** `@scope/a`'s region has lost its end marker, so a lenient read would run on through `@scope/b` and the tail. */
function bodyMissingEndMarker(): string {
  const regions = renderNotesRegion({ '@scope/a': 'EDIT A', '@scope/b': 'EDIT B' });
  return [regions.replace('<!-- releasekit-notes-end:@scope/a -->', ''), '---', MERGE_HINT].join('\n');
}

/** Unless seeded otherwise, a PR read from the forge is a merged standing PR. */
async function mockForge(seed: FakeForgeSeed = {}): Promise<FakeForge> {
  const { forgeFor } = await import('../../src/github.js');
  const forge = createFakeForge(seed);
  const read = forge.getPullRequest.bind(forge);
  forge.getPullRequest = async (prNumber) => ({ merged: true, headRef: 'release/next', ...(await read(prNumber)) });
  vi.mocked(forgeFor).mockReturnValue(forge);
  return forge;
}

function openStandingPR(number: number, labels: string[] = []) {
  return { number, url: `https://github.com/owner/repo/pull/${number}`, labels };
}

const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const actor = (login: string) => (login === BOT.login ? BOT : { login, type: 'User' });

/** Standing PR #99's body, opened by the bot, edited by each of `logins` in turn. */
function editedBy(logins: string | string[], body: string): FakeForgeSeed['authoredBodies'] {
  const editors = [logins].flat().reverse().map(actor);
  return { PR_99: { body, author: BOT, editor: editors[0], editors: [...editors, BOT] } };
}

function labelEvent(action: 'labeled' | 'unlabeled', label: string, login: string) {
  return { action, label, actor: actor(login) };
}

const baseManifest: StandingPRManifest = {
  schemaVersion: 1,
  versionOutput: withPackageChangelogs(createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }])),
  releaseNotes: { '@scope/core': '- added new feature' },
  notesFiles: ['packages/core/CHANGELOG.md'],
  createdAt: '2024-01-01T00:00:00.000Z',
  baseSha: 'abc123',
};

describe('serializeManifest / parseManifest', () => {
  it('should round-trip a manifest through serialize/parse', () => {
    const serialized = serializeManifest(baseManifest);
    expect(serialized).toContain('<!-- releasekit-manifest -->');
    expect(serialized).toMatch(/<!-- gzip-base64 [A-Za-z0-9+/=]+ -->/);

    const parsed = parseManifest(serialized);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.versionOutput.updates).toHaveLength(1);
    expect(parsed.releaseNotes['@scope/core']).toBe('- added new feature');
    expect(parsed.baseSha).toBe('abc123');
  });

  it('should keep field order from the serialized manifest', () => {
    const changelog = {
      entries: [{ description: 'fix', type: 'fixed' }],
      repoUrl: null,
      revisionRange: 'HEAD',
      previousVersion: null,
      version: '1.2.3',
      packageName: '@scope/core',
    };
    const manifest = { ...baseManifest, versionOutput: { ...baseManifest.versionOutput, changelogs: [changelog] } };

    const parsed = parseManifest(serializeManifest(manifest));

    expect(JSON.stringify(parsed.versionOutput.changelogs[0])).toBe(JSON.stringify(changelog));
  });

  it('should throw when manifest comment is missing', () => {
    expect(() => parseManifest('No marker here')).toThrow(/not found or malformed/);
  });

  it.each(['base64', 'gzip-base64'])('should throw when a %s manifest is invalid', (encoding) => {
    const bad = `<!-- releasekit-manifest -->\n<!-- ${encoding} !!!invalid!!! -->`;
    expect(() => parseManifest(bad)).toThrow(/encoding is invalid|malformed/);
  });

  it('should refuse a small comment that decompresses past the size limit', () => {
    const bomb = serializeManifest({ ...baseManifest, releaseNotes: { '@scope/core': 'a'.repeat(2_000_000) } });
    expect(bomb.length).toBeLessThan(10_000);
    expect(() => parseManifest(bomb)).toThrow(/too large/);
  });

  it('should throw when schemaVersion is incompatible', () => {
    const wrongVersion = serializeManifest({ ...baseManifest, schemaVersion: 99 as unknown as 1 });
    expect(() => parseManifest(wrongVersion)).toThrow(/incompatible/);
  });

  it('should accept a v1 manifest without firstUpdatedAt (backward compat)', () => {
    const v1Manifest = { ...baseManifest, schemaVersion: 1 as const };
    const serialized = serializeManifest(v1Manifest);
    const parsed = parseManifest(serialized);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.firstUpdatedAt).toBeUndefined();
  });

  it('should round-trip a v2 manifest with firstUpdatedAt', () => {
    const v2Manifest = {
      ...baseManifest,
      schemaVersion: 2 as const,
      firstUpdatedAt: '2024-06-01T12:00:00.000Z',
    };
    const serialized = serializeManifest(v2Manifest);
    const parsed = parseManifest(serialized);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.firstUpdatedAt).toBe('2024-06-01T12:00:00.000Z');
  });

  it('should round-trip overrideLabels', () => {
    const m = { ...baseManifest, schemaVersion: 2 as const, overrideLabels: ['bump:major', 'channel:prerelease'] };
    const parsed = parseManifest(serializeManifest(m));
    expect(parsed.overrideLabels).toEqual(['bump:major', 'channel:prerelease']);
  });

  it('should accept a manifest without overrideLabels (backward compat)', () => {
    const parsed = parseManifest(serializeManifest(baseManifest));
    expect(parsed.overrideLabels).toBeUndefined();
  });

  it('should round-trip graduated packages', () => {
    const m = { ...baseManifest, schemaVersion: 2 as const, graduated: ['@scope/a', '@scope/b'] };
    const parsed = parseManifest(serializeManifest(m));
    expect(parsed.graduated).toEqual(['@scope/a', '@scope/b']);
  });

  it('should accept a manifest without graduated (backward compat)', () => {
    const parsed = parseManifest(serializeManifest(baseManifest));
    expect(parsed.graduated).toBeUndefined();
  });

  it('should reject a shared-package entry reference outside the pool', () => {
    const changelog = { ...baseManifest.versionOutput.changelogs[0], sharedPackageEntryRefs: [1] };
    const m = {
      ...baseManifest,
      versionOutput: { ...baseManifest.versionOutput, changelogs: [changelog] },
      sharedPackageEntryPool: [{ type: 'fixed', description: 'Fix shared', sharedPackage: true }],
    };
    expect(() => parseManifest(rawManifestComment(m))).toThrow(
      'versionOutput.changelogs.0.sharedPackageEntryRefs: 1 is not in sharedPackageEntryPool',
    );
  });

  it('should reject an update whose files is not a string array', () => {
    const update = { ...baseManifest.versionOutput.updates[0], files: 'pubspec.yaml' };
    const m = { ...baseManifest, versionOutput: { ...baseManifest.versionOutput, updates: [update] } };
    expect(() => parseManifest(serializeManifest(m as unknown as typeof baseManifest))).toThrow(/failed validation/);
  });
});

describe('runStandingPRUpdate', () => {
  const originalEnv = { ...process.env };

  const defaultConfig = {
    ci: {
      standingPr: {
        branch: 'release/next',
        labels: ['release'],
        deleteBranchOnMerge: true,
        mergeMethod: 'squash',
        title: 'chore: release ${count} package(s)',
      },
      releaseStrategy: 'standing-pr',
      releaseTrigger: 'label',
      prPreview: { enabled: true, markStaleAfterRelease: false },
      labels: {
        graduate: 'release:graduate',
        prerelease: 'channel:prerelease',
        skip: 'release:skip',
        immediate: 'release:immediate',
        previewNotes: 'release:preview-notes',
        major: 'bump:major',
        minor: 'bump:minor',
        patch: 'bump:patch',
        withPrerequisites: 'release:with-prerequisites',
      },
    },
    git: { branch: 'main', remote: 'origin', pushMethod: 'auto' },
    release: { ci: { skipPatterns: ['chore: release '] } },
    // The schema defaults sync to true; most cases here release packages separately.
    version: { sync: false },
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    process.env.GITHUB_TOKEN = 'test-token';
    // The host CI's event would otherwise pick the run's path.
    delete process.env.GITHUB_EVENT_NAME;

    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue(defaultConfig as ReturnType<typeof loadConfig>);
    workspacePackages = [];
    mergedVersions = {};

    // HEAD SHA defaults to 'abc123' (the status-check sha the gate assertions key on); the HEAD
    // subject defaults to a non-release commit so the skip-pattern guards pass.
    setupGit();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('should return noop when HEAD commit matches skip pattern', async () => {
    fakeGit.subjects = ['chore: release @scope/core v1.2.3'];

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result.action).toBe('noop');
  });

  const RUN_ID = '1001';
  const bannerOf = (runId: string) =>
    [
      `<!-- releasekit-processing:${runId} -->`,
      `> 🔄 **Updating the release PR** to reflect your change… ([run details](https://github.com/owner/repo/actions/runs/${runId}))`,
      '<!-- releasekit-processing-end -->',
    ].join('\n');

  async function asRun(eventName: string, action?: string) {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ action, sender: { login: 'maintainer', type: 'User' } }));
    process.env.GITHUB_EVENT_NAME = eventName;
    process.env.GITHUB_EVENT_PATH = '/event.json';
    process.env.GITHUB_SERVER_URL = 'https://github.com';
    process.env.GITHUB_RUN_ID = RUN_ID;
  }

  describe('a release landing on the base branch', () => {
    const RELEASED = { packageName: '@scope/core', newVersion: '0.29.0' };
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

    async function mockQueuedUpdate() {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.30.0' }]);
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    }

    /** A feeder sits on top of the standing PR's merge, so HEAD is no release commit. */
    async function mergedStandingPR(
      opts: { mergedMinutesAgo?: number; tagged?: boolean; failureReport?: boolean } = {},
    ) {
      setupGit({ remoteTags: { origin: opts.tagged ? { '@scope/core@v0.29.0': 'notes-commit' } : {} } });
      const manifest = { ...baseManifest, versionOutput: withPackageChangelogs(createMockVersionOutput([RELEASED])) };
      const comments = [{ id: 1, prNumber: 318, body: serializeManifest(manifest) }];
      if (opts.failureReport) {
        comments.push({
          id: 2,
          prNumber: 318,
          body: renderFailureReport({
            versionOutput: manifest.versionOutput as unknown as Parameters<
              typeof renderFailureReport
            >[0]['versionOutput'],
            failedStage: 'npm-publish',
            errorMessage: 'npm 403',
            recovery: { mode: 'standing-pr', standingPrNumber: 318 },
          }),
        });
      }
      return mockForge({
        standingPR: openStandingPR(99),
        recentlyClosedPRs: [
          { number: 318, mergedAt: minutesAgo(opts.mergedMinutesAgo ?? 5).toISOString() },
          { number: 300, mergedAt: minutesAgo(600).toISOString() },
        ],
        comments,
      });
    }

    const update = (ack?: boolean) =>
      runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false, ack });

    it('should wait, with the reason, while a merged standing PR is untagged under a feeder commit', async () => {
      await mockQueuedUpdate();
      const forge = await mergedStandingPR();

      const result = await update();

      expect(result).toEqual({
        action: 'noop',
        reason: expect.stringMatching(
          /still publishing: standing PR #318 \(@scope\/core@v0\.29\.0 not on the remote\)/,
        ),
      });
      expect(forge.updatedPullRequests).toHaveLength(0);
      expect(forge.createdPullRequests).toHaveLength(0);
      expect(fakeGit.pushed).toHaveLength(0);
    });

    it('should update once the release is tagged', async () => {
      await mockQueuedUpdate();
      await mergedStandingPR({ tagged: true });

      expect((await update()).action).toBe('updated');
      // Its tags sit on a notes commit off the base branch, which only a tags fetch brings in for the analysis.
      expect(await fakeGit.listTags()).toContain('@scope/core@v0.29.0');
    });

    it('should update when the untagged release has a publish-failure report', async () => {
      await mockQueuedUpdate();
      await mergedStandingPR({ failureReport: true });

      expect((await update()).action).toBe('updated');
    });

    it('should update with a warning once the untagged release is past the backstop', async () => {
      await mockQueuedUpdate();
      await mergedStandingPR({ mergedMinutesAgo: 150 });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());

      expect((await update()).action).toBe('updated');
      expect(logged.mock.calls.map(([line]) => String(line))).toEqual(
        expect.arrayContaining([
          expect.stringContaining('standing PR #318 (@scope/core@v0.29.0 not on the remote) is still untagged 2h 30m'),
        ]),
      );
    });

    it('should analyse the latest base in a reconcile, rebuilding a standing PR that holds a newer feeder', async () => {
      // The publish job's checkout is the release's merge commit, with nothing queued; origin/main has a feeder on top.
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const feeder = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.30.0' }]);
      vi.mocked(runVersionStep).mockImplementation(
        async () =>
          (fakeGit.resetTo.includes('origin/main') ? feeder : createMockVersionOutput([])) as unknown as Awaited<
            ReturnType<typeof runVersionStep>
          >,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mergedStandingPR({ tagged: true });
      fakeGit.subjects = ['chore: release v0.29.0 (#318)'];

      const result = await runStandingPRUpdate({
        projectDir: '/test',
        verbose: false,
        quiet: false,
        json: false,
        reconcile: true,
      });

      expect(result.action).toBe('updated');
      expect(forge.updatedPullRequests.some((u) => u.changes.state === 'closed')).toBe(false);
    });

    it('should wait while a direct release commit has none of its tags', async () => {
      await mockQueuedUpdate();
      const releaseSha = 'd'.repeat(40);
      const committedAt = Math.floor(minutesAgo(5).getTime() / 1000);
      setupGit({
        remoteTags: { origin: { 'v0.28.0': 'old-release' } },
        commits: {
          'origin/main': [
            `${'f'.repeat(40)}\t${releaseSha}\t${committedAt + 60}\tfeat: a feeder (#321)`,
            `${releaseSha}\t${'e'.repeat(40)}\t${committedAt}\tchore: release v0.29.0`,
          ].join('\n'),
        },
      });
      await mockForge({ standingPR: openStandingPR(99) });

      expect(await update()).toEqual({
        action: 'noop',
        reason: expect.stringContaining(`release commit ${releaseSha.slice(0, 7)} (no tags on the remote)`),
      });
    });

    it('should clear its in-progress banner when it waits', async () => {
      await mockQueuedUpdate();
      const forge = await mergedStandingPR();
      await asRun('pull_request', 'edited');

      const result = await update(true);

      expect(result.reason).toMatch(/still publishing/);
      expect(forge.updatedPullRequests.map((u) => u.changes.body)).toEqual([`${bannerOf(RUN_ID)}\n\n`, '']);
    });

    describe('with the release commit at HEAD', () => {
      const RELEASE_SHA = 'd'.repeat(40);

      /** A direct release's commit at HEAD, as a `release:immediate` release leaves it, with the standing PR open. */
      async function releaseCommitAtHead(opts: { tagged: boolean }) {
        const { loadConfig } = await import('@releasekit/config');
        vi.mocked(loadConfig).mockReturnValue({
          ...defaultConfig,
          ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, minAge: '6h' } },
        } as ReturnType<typeof loadConfig>);
        await mockQueuedUpdate();
        const committedAt = Math.floor(minutesAgo(5).getTime() / 1000);
        setupGit({
          subject: 'chore: release v0.29.0',
          remoteTags: { origin: opts.tagged ? { 'v0.29.0': RELEASE_SHA } : { 'v0.28.0': 'old-release' } },
          commits: { 'origin/main': `${RELEASE_SHA}\t${'e'.repeat(40)}\t${committedAt}\tchore: release v0.29.0` },
        });
        const manifest = serializeManifest({
          ...baseManifest,
          schemaVersion: 2,
          firstUpdatedAt: minutesAgo(30).toISOString(),
        });
        return mockForge({ standingPR: openStandingPR(99), comments: [{ id: 77, body: manifest }] });
      }

      it('should advance the minAge check on a scheduled run once the release is tagged', async () => {
        const forge = await releaseCommitAtHead({ tagged: true });
        process.env.GITHUB_EVENT_NAME = 'schedule';

        expect((await update()).action).toBe('updated');
        expect(forge.commitStatuses).toContainEqual(
          expect.objectContaining({ state: 'pending', description: expect.stringMatching(/Waiting .+ for minAge/) }),
        );
      });

      it('should wait on a scheduled run, without analysing the bumps, while the release is untagged', async () => {
        const forge = await releaseCommitAtHead({ tagged: false });
        process.env.GITHUB_EVENT_NAME = 'schedule';
        const { runVersionStep } = await import('../../src/steps.js');

        expect(await update()).toEqual({
          action: 'noop',
          reason: expect.stringContaining(`release commit ${RELEASE_SHA.slice(0, 7)} (no tags on the remote)`),
        });
        expect(runVersionStep).not.toHaveBeenCalled();
        expect(forge.commitStatuses).toHaveLength(0);
        expect(fakeGit.pushed).toHaveLength(0);
      });

      it('should update on a dispatched run, as the example relays a label or checkbox change', async () => {
        await releaseCommitAtHead({ tagged: true });
        await asRun('workflow_dispatch');

        expect((await update()).action).toBe('updated');
      });

      it("should skip the release commit's own push run", async () => {
        const forge = await releaseCommitAtHead({ tagged: true });
        process.env.GITHUB_EVENT_NAME = 'push';

        expect(await update()).toEqual({ action: 'noop' });
        expect(forge.commitStatuses).toHaveLength(0);
      });
    });
  });

  describe('the in-progress banner', () => {
    const LIVE_BODY = 'the live body';

    async function standingPRWithBody(body = LIVE_BODY) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      return mockForge({ standingPR: openStandingPR(99), pullRequests: { 99: { body, labels: [] } } });
    }

    const update = (ack: boolean) =>
      runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false, ack });
    const bodyWrites = (forge: FakeForge) => forge.updatedPullRequests.flatMap((u) => u.changes.body ?? []);

    it('should post its banner before the rebuild, which leaves a body without one', async () => {
      const forge = await standingPRWithBody();
      await asRun('pull_request', 'edited');

      expect((await update(true)).action).toBe('updated');

      const writes = bodyWrites(forge);
      expect(writes).toHaveLength(2);
      expect(writes[0]).toBe(`${bannerOf(RUN_ID)}\n\n${LIVE_BODY}`);
      expect(writes[1]).not.toContain('releasekit-processing');
    });

    it('should remove its banner when the update fails', async () => {
      const forge = await standingPRWithBody();
      const { runVersionStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockRejectedValue(new Error('version step failed'));
      await asRun('pull_request', 'labeled');

      await expect(update(true)).rejects.toThrow('version step failed');

      expect(bodyWrites(forge)).toEqual([`${bannerOf(RUN_ID)}\n\n${LIVE_BODY}`, LIVE_BODY]);
    });

    it('should post its banner on a dispatched run', async () => {
      const forge = await standingPRWithBody();
      await asRun('workflow_dispatch');

      expect((await update(true)).action).toBe('updated');

      expect(bodyWrites(forge)[0]).toBe(`${bannerOf(RUN_ID)}\n\n${LIVE_BODY}`);
    });

    it("should replace another run's banner rather than stack its own", async () => {
      const forge = await standingPRWithBody(`${bannerOf('999')}\n\n${LIVE_BODY}`);
      await asRun('pull_request', 'unlabeled');

      await update(true);

      expect(bodyWrites(forge)[0]).toBe(`${bannerOf(RUN_ID)}\n\n${LIVE_BODY}`);
    });

    it("should leave another run's banner in place when it clears its own", async () => {
      const forge = await standingPRWithBody();
      const { runVersionStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockImplementation(async () => {
        // A newer run replaces this run's banner with its own.
        await forge.updatePullRequest(99, { body: `${bannerOf('1002')}\n\n${LIVE_BODY}` });
        throw new Error('version step failed');
      });
      await asRun('pull_request', 'edited');

      await expect(update(true)).rejects.toThrow('version step failed');

      expect((await forge.getPullRequest(99)).body).toBe(`${bannerOf('1002')}\n\n${LIVE_BODY}`);
    });

    it('should still update when the banner write fails', async () => {
      const forge = await standingPRWithBody();
      vi.spyOn(forge, 'updatePullRequest').mockRejectedValueOnce(new Error('HTTP 502'));
      await asRun('pull_request', 'edited');

      expect((await update(true)).action).toBe('updated');
    });

    it.each([
      { run: 'a push', event: 'push', action: undefined, ack: true },
      { run: 'a schedule', event: 'schedule', action: undefined, ack: true },
      { run: 'an edit without --ack', event: 'pull_request', action: 'edited', ack: false },
    ])('should post no banner on $run run', async ({ event, action, ack }) => {
      const forge = await standingPRWithBody();
      await asRun(event, action);

      expect((await update(ack)).action).toBe('updated');

      expect(bodyWrites(forge).some((body) => body.includes('releasekit-processing'))).toBe(false);
    });
  });

  it('should bypass the skip-pattern guard when reconcile is set', async () => {
    // A release-commit HEAD is the post-release reconcile scenario.
    fakeGit.subjects = ['chore: release @scope/core v1.2.3'];

    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
      reconcile: true,
    });

    expect(result.action).toBe('created');
    expect(forge.createdPullRequests).toHaveLength(1);
  });

  it('should target main when git.branch is unset', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ...defaultConfig,
      git: { remote: 'origin', pushMethod: 'auto' },
    } as ReturnType<typeof loadConfig>);
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(forge.createdPullRequests[0]?.base).toBe('main');
  });

  it('should enable prerequisites in the version run when the with-prerequisites label is present', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/app', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    await mockForge({ standingPR: openStandingPR(99, ['release:with-prerequisites']) });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    // The dry-run call is the first one.
    const firstCall = vi.mocked(runVersionStep).mock.calls[0]?.[0] as { includePrerequisites?: boolean };
    expect(firstCall.includePrerequisites).toBe(true);
  });

  it('should render the PR body grouped by target → its prerequisites', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/app', newVersion: '2.0.0', role: 'target' },
        { packageName: '@scope/core', newVersion: '1.1.0', role: 'prerequisite', prerequisiteOf: ['@scope/app'] },
      ]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/app',
          version: '2.0.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [],
        },
        {
          packageName: '@scope/core',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).toContain('@scope/app');
    expect(body).toContain('→ 2.0.0'); // target row
    expect(body).toContain('prerequisite');
    expect(body).toContain('@scope/core');
    expect(body).toContain('→ 1.1.0'); // prerequisite row
  });

  it('should list a prerequisite whose target has no update entry rather than render an empty body', async () => {
    // @scope/app had no releasable change, so the engine emits no update for it and it's never tagged 'target'.
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/core', newVersion: '1.1.0', role: 'prerequisite', prerequisiteOf: ['@scope/app'] },
      ]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).toContain('@scope/core');
    expect(body).toContain('→ 1.1.0');
  });

  it('should exclude a package the maintainer unticked in the selection region', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const priorBody = [
      '<!-- releasekit-selection -->',
      '',
      '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
      '- [ ] `@scope/b` → 2.0.0 <!-- rk-sel:@scope/b -->',
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: priorBody, labels: [] } },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
    expect(writeCall.exclude).toEqual(['@scope/b']);

    const updatedBody = forge.updatedPullRequests[0]?.changes.body ?? '';
    expect(updatedBody).toContain('- [ ] `@scope/b`');
    expect(updatedBody).toContain('- [x] `@scope/a`');
  });

  describe('reading the selection from an edited body', () => {
    const threePackageOutput = async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = {
        ...createMockVersionOutput([
          { packageName: '@scope/a', newVersion: '1.1.0' },
          { packageName: '@scope/b', newVersion: '2.0.0' },
          { packageName: '@scope/c', newVersion: '3.0.0' },
        ]),
        strategy: 'async' as const,
      };
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    };

    const bodyWithChangelogLine = (changelogLine: string) =>
      [
        '<!-- releasekit-selection -->',
        '',
        '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
        '  <details><summary>1 entry</summary>',
        '',
        `  ${changelogLine}`,
        '',
        '  </details>',
        '- [x] `@scope/b` → 2.0.0 <!-- rk-sel:@scope/b -->',
        '- [ ] `@scope/c` → 3.0.0 <!-- rk-sel:@scope/c -->',
        '',
        '<!-- releasekit-selection-end -->',
      ].join('\n');

    const excludeFor = async (body: string) => {
      await threePackageOutput();
      await mockForge({ standingPR: openStandingPR(99), pullRequests: { 99: { body, labels: [] } } });
      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });
      const { runVersionStep } = await import('../../src/steps.js');
      return (vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] } | undefined)?.exclude;
    };

    it.each([
      ['a row behind the changelog quote', '> - [ ] <!-- rk-sel:@scope/b -->'],
      ['a row marker mid-line', '- fix: handle [ ] <!-- rk-sel:@scope/b --> in titles'],
      ['a region closer mid-line', '> - fix: drop the <!-- releasekit-selection-end --> marker'],
    ])('should ignore %s copied into a changelog', async (_label, forgery) => {
      expect(await excludeFor(bodyWithChangelogLine(forgery))).toEqual(['@scope/c']);
    });

    it('should hold back an unticked row with a note typed after its marker', async () => {
      const body = bodyWithChangelogLine('> - fix: something').replace(
        '<!-- rk-sel:@scope/c -->',
        '<!-- rk-sel:@scope/c --> (waiting on QA)',
      );
      expect(await excludeFor(body)).toEqual(['@scope/c']);
    });

    it('should read a CRLF body with trailing whitespace like its LF form', async () => {
      const lf = bodyWithChangelogLine('> - fix: something');
      const crlf = lf
        .split('\n')
        .map((line) => `${line}  `)
        .join('\r\n');
      expect(await excludeFor(crlf)).toEqual(['@scope/c']);
    });
  });

  // The workspace resolver returns both packages so the primary anchors the plugin as its child.
  const withPrimaries = async (standingPr: Record<string, unknown> = {}) => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: {
          branch: 'release/next',
          deleteBranchOnMerge: true,
          selection: 'streamlined',
          ...standingPr,
        },
      },
      git: { branch: 'main' },
      release: { ci: { skipPatterns: ['chore: release '] } },
      version: {
        sync: false,
        groups: { tauri: { sync: 'linked', packages: ['@wdio/tauri-*'] } },
        primaryPackages: ['@wdio/tauri-service'],
      },
    } as unknown as ReturnType<typeof import('@releasekit/config').loadConfig>);
    workspacePackages = ['@wdio/tauri-service', '@wdio/tauri-plugin'].map((name) => workspacePackage(name));
  };

  const tauriVersionOutput = {
    dryRun: false,
    strategy: 'group',
    updates: [
      {
        packageName: '@wdio/tauri-service',
        newVersion: '1.4.0',
        filePath: 'packages/svc/package.json',
        group: 'tauri',
      },
      { packageName: '@wdio/tauri-plugin', newVersion: '1.4.0', filePath: 'packages/plg/package.json', group: 'tauri' },
    ],
    changelogs: [],
    tags: [],
    commitMessage: 'chore: release tauri',
    sharedEntries: [],
  };

  it('should render a streamlined release unit with read-only coupled children', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    await withPrimaries();
    vi.mocked(runVersionStep).mockResolvedValue(
      tauriVersionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
    );
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });
    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).toContain('- [x] **`@wdio/tauri-service`**');
    expect(body).toContain('<details><summary>ships 1 coupled</summary>');
    expect(body).toContain('- `@wdio/tauri-plugin`');
    expect(body).toContain('· coupled');
    expect(body).not.toContain('rk-sel:@wdio/tauri-plugin');
  });

  it.each([{ labels: [] as string[] }, { labels: ['graduate:@wdio/tauri-service'] }])(
    'should cascade a held-back primary to hold back its whole unit, with labels $labels',
    async ({ labels }) => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      await withPrimaries();
      vi.mocked(runVersionStep).mockResolvedValue(
        tauriVersionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const priorBody = [
        '<!-- releasekit-selection -->',
        '',
        '- [ ] **`@wdio/tauri-service`** → 1.4.0 <!-- rk-sel:@wdio/tauri-service -->',
        '  <details><summary>ships 1 coupled</summary>',
        '',
        '  - `@wdio/tauri-plugin` → 1.4.0 · coupled',
        '  </details>',
        '',
        '<!-- releasekit-selection-end -->',
      ].join('\n');
      const forge = await mockForge({
        standingPR: openStandingPR(99),
        pullRequests: { 99: { body: priorBody, labels } },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(vi.mocked(runVersionStep)).toHaveBeenCalledTimes(1);
      const writes = [...forge.createdComments, ...forge.updatedComments].map((c) => c.body);
      const manifest = parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) ?? '');
      expect(manifest.deselected).toEqual(['@wdio/tauri-plugin', '@wdio/tauri-service']);
      expect(forge.commitStatuses).toContainEqual(
        expect.objectContaining({
          state: 'pending',
          description: 'Nothing ticked to release: re-tick a package to release it',
        }),
      );
    },
  );

  describe('streamlined primaries with a prerequisite and an orphan', () => {
    // `@app/x` has no group but a prerequisite, `@app/y` anchors a group, and `@app/z` sits outside both units.
    const run = async (ticked: { x: boolean; y: boolean; z: boolean }) => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, selection: 'streamlined' } },
        git: { branch: 'main' },
        release: { ci: { skipPatterns: ['chore: release '] } },
        version: {
          sync: false,
          groups: { y: { sync: 'linked', packages: ['@app/y', '@app/y-plugin'] } },
          primaryPackages: ['@app/x', '@app/y'],
        },
      } as unknown as ReturnType<typeof loadConfig>);
      workspacePackages = ['@app/x', '@app/x-core', '@app/y', '@app/y-plugin', '@app/z'].map((name) =>
        workspacePackage(name),
      );

      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue({
        dryRun: false,
        strategy: 'async',
        updates: [
          { packageName: '@app/x', newVersion: '1.1.0', filePath: 'packages/x/package.json', role: 'target' },
          {
            packageName: '@app/x-core',
            newVersion: '0.3.0',
            filePath: 'packages/x-core/package.json',
            role: 'prerequisite',
            prerequisiteOf: ['@app/x'],
          },
          { packageName: '@app/y', newVersion: '2.1.0', filePath: 'packages/y/package.json', group: 'y' },
          { packageName: '@app/y-plugin', newVersion: '2.1.0', filePath: 'packages/y-plugin/package.json', group: 'y' },
          { packageName: '@app/z', newVersion: '0.5.1', filePath: 'packages/z/package.json' },
        ],
        changelogs: [],
        tags: [],
        commitMessage: 'chore: release',
        sharedEntries: [],
      } as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const box = (on: boolean) => (on ? '[x]' : '[ ]');
      const priorBody = [
        '<!-- releasekit-selection -->',
        '',
        `- ${box(ticked.x)} **\`@app/x\`** → 1.1.0 <!-- rk-sel:@app/x -->`,
        `- ${box(ticked.y)} **\`@app/y\`** → 2.1.0 <!-- rk-sel:@app/y -->`,
        `- ${box(ticked.z)} \`@app/z\` → 0.5.1 <!-- rk-sel:@app/z -->`,
        '',
        '<!-- releasekit-selection-end -->',
      ].join('\n');
      const forge = await mockForge({
        standingPR: openStandingPR(99),
        pullRequests: { 99: { body: priorBody, labels: [] } },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
      return {
        exclude: writeCall.exclude?.slice().sort(),
        body: forge.updatedPullRequests[0]?.changes.body ?? '',
      };
    };

    it('should give the orphan its own row and ship it while a primary is held back', async () => {
      const { exclude, body } = await run({ x: true, y: false, z: true });

      expect(body).toContain('- [x] `@app/z` → 0.5.1 <!-- rk-sel:@app/z -->');
      expect(body).not.toContain('  - `@app/z`');
      expect(exclude).toEqual(['@app/y', '@app/y-plugin']);
    });

    it('should hold back only the orphan when it is unticked', async () => {
      const { exclude } = await run({ x: true, y: true, z: false });

      expect(exclude).toEqual(['@app/z']);
    });

    it("should hold back a primary's prerequisite with it while another primary ships", async () => {
      const { exclude } = await run({ x: false, y: true, z: true });

      expect(exclude).toEqual(['@app/x', '@app/x-core']);
    });
  });

  describe('an unticked dependency of a releasing package', () => {
    const pkg = (dir: string, name: string, manifest: Record<string, unknown> = {}) =>
      ({ dir: `/test/packages/${dir}`, packageJson: { name, version: '1.0.0', ...manifest } }) as unknown as Package;
    // A package.json here only marks a package as npm; its deps come from `workspacePackages`.
    const manifests: Record<string, string> = {
      '/test/packages/tauri/package.json': '{}',
      '/test/packages/electron/package.json': '{}',
      '/test/packages/types/package.json': '{}',
      '/test/packages/utils/package.json': '{}',
      '/test/packages/app/package.json': '{}',
      '/test/packages/tauri-plugin/Cargo.toml':
        '[package]\nname = "tauri-plugin-zubridge"\nversion = "1.0.0"\n\n' +
        '[dependencies]\nzubridge-core = { path = "../core", version = "0.1.0" }\n',
      '/test/packages/core/Cargo.toml': '[package]\nname = "zubridge-core"\nversion = "0.1.0"\n',
    };

    const run = async (
      unticked: string,
      primaryPackages = ['@zubridge/tauri', '@zubridge/electron'],
      writeOnly: Array<{ packageName: string; newVersion: string; filePath: string }> = [],
    ) => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, selection: 'streamlined' } },
        git: { branch: 'main' },
        release: { ci: { skipPatterns: ['chore: release '] } },
        version: {
          sync: false,
          groups: { tauri: { sync: 'fixed', packages: ['@zubridge/tauri', 'tauri-plugin-zubridge'] } },
          primaryPackages,
        },
      } as unknown as ReturnType<typeof loadConfig>);
      workspacePackages = [
        pkg('tauri', '@zubridge/tauri', { dependencies: { '@zubridge/types': 'workspace:*' } }),
        pkg('tauri-plugin', 'tauri-plugin-zubridge'),
        pkg('core', 'zubridge-core'),
        pkg('types', '@zubridge/types'),
        pkg('electron', '@zubridge/electron', { devDependencies: { '@zubridge/utils': 'workspace:*' } }),
        pkg('utils', '@zubridge/utils'),
        pkg('app', '@zubridge/app', { dependencies: { '@zubridge/types': 'workspace:*' } }),
      ];
      const fs = await import('node:fs');
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) in manifests);
      vi.mocked(fs.readFileSync).mockImplementation(((p: string) => manifests[String(p)]) as typeof fs.readFileSync);

      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const dryOutput = {
        dryRun: false,
        strategy: 'group',
        updates: [
          {
            packageName: '@zubridge/tauri',
            newVersion: '1.1.0',
            filePath: 'packages/tauri/package.json',
            group: 'tauri',
          },
          {
            packageName: 'tauri-plugin-zubridge',
            newVersion: '1.1.0',
            filePath: 'packages/tauri-plugin/Cargo.toml',
            group: 'tauri',
          },
          { packageName: 'zubridge-core', newVersion: '0.2.0', filePath: 'packages/core/Cargo.toml' },
          { packageName: '@zubridge/types', newVersion: '1.1.0', filePath: 'packages/types/package.json' },
          { packageName: '@zubridge/electron', newVersion: '1.1.0', filePath: 'packages/electron/package.json' },
          { packageName: '@zubridge/utils', newVersion: '1.0.1', filePath: 'packages/utils/package.json' },
        ],
        changelogs: [],
        tags: [],
        commitMessage: 'chore: release',
        sharedEntries: [],
      };
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(dryOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce({ ...dryOutput, updates: [...dryOutput.updates, ...writeOnly] } as unknown as Awaited<
          ReturnType<typeof runVersionStep>
        >);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const rows = ['@zubridge/tauri', '@zubridge/electron', '@zubridge/types', '@zubridge/utils', 'zubridge-core'];
      const priorBody = [
        '<!-- releasekit-selection -->',
        '',
        ...rows.map((name) => `- ${name === unticked ? '[ ]' : '[x]'} \`${name}\` <!-- rk-sel:${name} -->`),
        '',
        '<!-- releasekit-selection-end -->',
      ].join('\n');
      const forge = await mockForge({
        standingPR: openStandingPR(99),
        pullRequests: { 99: { body: priorBody, labels: [] } },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
      return { exclude: writeCall.exclude, body: forge.updatedPullRequests[0]?.changes.body ?? '' };
    };

    it('should warn about an npm runtime dependency, still holding it back', async () => {
      const { exclude, body } = await run('@zubridge/types');

      expect(body).toContain(
        '> ⚠️ `@zubridge/types` is a dependency of `@zubridge/tauri`, which is still releasing — unticking it publishes `@zubridge/tauri` against an unreleased `@zubridge/types`.',
      );
      expect(exclude).toEqual(['@zubridge/types']);
    });

    it("should warn about a Cargo path dependency of a primary's group member", async () => {
      const { body } = await run('zubridge-core');

      expect(body).toContain(
        '> ⚠️ `zubridge-core` is a dependency of `tauri-plugin-zubridge`, which is still releasing',
      );
    });

    it('should not warn about a dependency only a devDependencies entry names', async () => {
      const { exclude, body } = await run('@zubridge/utils');

      expect(body).not.toContain('⚠️');
      expect(exclude).toEqual(['@zubridge/utils']);
    });

    it('should warn about a dependency of a package only the write releases, such as a ticked graduation', async () => {
      const { body } = await run('@zubridge/types', undefined, [
        { packageName: '@zubridge/app', newVersion: '2.0.0', filePath: 'packages/app/package.json' },
      ]);

      expect(body).toContain(
        '> ⚠️ `@zubridge/types` is a dependency of `@zubridge/app`, `@zubridge/tauri`, which are still releasing — unticking it publishes them against an unreleased `@zubridge/types`.',
      );
    });

    it('should warn about a dependency that is itself a primary while its dependent unit releases', async () => {
      const { body } = await run('@zubridge/types', ['@zubridge/tauri', '@zubridge/electron', '@zubridge/types']);

      expect(body).toContain('> ⚠️ `@zubridge/types` is a dependency of `@zubridge/tauri`, which is still releasing');
    });
  });

  it('should not post a selection notice for a held-back primary’s children under authorization', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    await withPrimaries({ authorization: { requiredPermission: 'admin' } });
    vi.mocked(runVersionStep).mockResolvedValue(
      tauriVersionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
    );
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const body = [
      '<!-- releasekit-selection -->',
      '',
      '- [ ] **`@wdio/tauri-service`** → 1.4.0 <!-- rk-sel:@wdio/tauri-service -->',
      '  <details><summary>ships 1 coupled</summary>',
      '',
      '  - `@wdio/tauri-plugin` → 1.4.0 · coupled',
      '  </details>',
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body, labels: [] } },
      authoredBodies: editedBy('rando', body),
      actorPermissions: { rando: 'write' },
      comments: [
        {
          id: 5,
          prNumber: 99,
          body: serializeManifest({ ...baseManifest, deselected: ['@wdio/tauri-plugin', '@wdio/tauri-service'] }),
        },
      ],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writes = [...forge.createdComments, ...forge.updatedComments].map((c) => c.body);
    const manifest = parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) ?? '');
    expect(manifest.deselected).toEqual(['@wdio/tauri-plugin', '@wdio/tauri-service']);
    expect(forge.upsertedComments.map((c) => c.marker)).not.toContain('<!-- releasekit-selection-denied -->');
  });

  const selectionBody = (untickedB = true) =>
    [
      '<!-- releasekit-selection -->',
      '',
      '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
      `- [${untickedB ? ' ' : 'x'}] \`@scope/b\` → 2.0.0 <!-- rk-sel:@scope/b -->`,
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');

  const withAuthz = async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ...defaultConfig,
      ci: {
        ...defaultConfig.ci,
        standingPr: { ...defaultConfig.ci.standingPr, authorization: { requiredPermission: 'admin' } },
      },
    } as unknown as ReturnType<typeof loadConfig>);
  };

  const withAuthzChannel = async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ...defaultConfig,
      ci: {
        ...defaultConfig.ci,
        standingPr: {
          ...defaultConfig.ci.standingPr,
          authorization: { requiredPermission: 'admin' },
          channelToggle: true,
        },
      },
    } as unknown as ReturnType<typeof loadConfig>);
  };

  // Identity is marker-driven, so the toggle prose is illustrative only.
  const channelBody = (preB: boolean) =>
    [
      '<!-- releasekit-selection -->',
      '',
      '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
      '  - [ ] ship as prerelease → `1.1.0-next.0` · `next` <!-- rk-pre:@scope/a -->',
      '- [x] `@scope/b` → 2.0.0 <!-- rk-sel:@scope/b -->',
      `  - [${preB ? 'x' : ' '}] ship as prerelease → \`2.0.0-next.0\` · \`next\` <!-- rk-pre:@scope/b -->`,
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');

  it('should honour an authorized actor’s checkbox untick', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: selectionBody(), labels: [] } },
      authoredBodies: editedBy('admin-user', selectionBody()),
      actorPermissions: { 'admin-user': 'admin' },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
    expect(writeCall.exclude).toEqual(['@scope/b']);
  });

  it('should ignore an unauthorized actor’s untick (manifest stays authoritative) and post a notice', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    // Body unticks @scope/b; the manifest holds back @scope/a.
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: selectionBody(), labels: [] } },
      authoredBodies: editedBy('rando', selectionBody()),
      actorPermissions: { rando: 'write' }, // below the 'admin' threshold
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, deselected: ['@scope/a'] }) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
    expect(writeCall.exclude).toEqual(['@scope/a']);
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-selection-denied -->')).toBe(true);
  });

  it('should not crash the run when the permission check throws — fails closed to the manifest', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: selectionBody(), labels: [] } },
      authoredBodies: editedBy('rando', selectionBody()),
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, deselected: [] }) }],
    });
    vi.spyOn(forge, 'getActorPermission').mockRejectedValue(Object.assign(new Error('429'), { status: 429 }));

    const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result.action).toBe('updated');
    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
    expect(writeCall.exclude).toEqual([]);
  });

  it('should keep the manifest’s release labels when the permission check throws', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:major']),
      pullRequests: { 99: { body: '', labels: [] } },
      labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'admin-user')] },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, overrideLabels: ['bump:major'] }) }],
    });
    vi.spyOn(forge, 'getActorPermission').mockRejectedValue(Object.assign(new Error('429'), { status: 429 }));

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBe('major');
    expect(forge.setLabelsCalls.at(-1)?.labels).toContain('bump:major');
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-label-denied -->')).toBe(false);
  });

  it('should honour an authorized actor’s release label when another actor’s permission check throws', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:minor', 'release:with-prerequisites']),
      pullRequests: { 99: { body: '', labels: [] } },
      actorPermissions: { 'admin-user': 'admin' },
      labelEvents: {
        99: [
          labelEvent('labeled', 'release:with-prerequisites', 'rando'),
          labelEvent('labeled', 'bump:minor', 'admin-user'),
        ],
      },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, overrideLabels: [] }) }],
    });
    const lookup = forge.getActorPermission.bind(forge);
    vi.spyOn(forge, 'getActorPermission').mockImplementation(async (login) =>
      login === 'rando' ? Promise.reject(new Error('403')) : lookup(login),
    );

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBe('minor');
    expect(forge.setLabelsCalls.at(-1)?.labels).toContain('bump:minor');
    expect(forge.setLabelsCalls.at(-1)?.labels).not.toContain('release:with-prerequisites');
  });

  it('should ignore + remove an unauthorized actor’s release label, preserving non-release labels', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:major', 'area:ci']),
      pullRequests: { 99: { body: '', labels: [] } },
      actorPermissions: { rando: 'write' },
      labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'rando')] },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, overrideLabels: [] }) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBeUndefined();
    const lastSetLabels = forge.setLabelsCalls.at(-1)?.labels ?? [];
    expect(lastSetLabels).not.toContain('bump:major');
    expect(lastSetLabels).toContain('area:ci');
    expect(lastSetLabels).toContain('release');
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-label-denied -->')).toBe(true);
  });

  it('should ignore a human-authored manifest and post its own', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    // rando added bump:major and, with the bot's manifest missing, posted one approving it.
    const forged = serializeManifest({ ...baseManifest, overrideLabels: ['bump:major'] });
    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:major']),
      pullRequests: { 99: { body: '', labels: [] } },
      actorPermissions: { rando: 'write' },
      labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'rando')] },
      comments: [{ id: 5, prNumber: 99, body: forged, user: { login: 'rando', type: 'User' } }],
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(logged.mock.calls.map(([line]) => String(line))).toEqual(
      expect.arrayContaining([expect.stringContaining("posted by 'rando', not by the bot account that opened #99")]),
    );

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBeUndefined();
    expect(forge.setLabelsCalls.at(-1)?.labels ?? []).not.toContain('bump:major');
    expect(forge.updatedComments.map((c) => c.commentId)).not.toContain(5);
    expect(
      forge.createdComments.some((c) => c.prNumber === 99 && c.body.startsWith('<!-- releasekit-manifest -->')),
    ).toBe(true);
  });

  it.each([
    ['ignore and rewrite in place a bot manifest someone else edited', { login: 'rando', type: 'User' }, undefined],
    ['honour a manifest the bot edited itself', { login: 'github-actions[bot]', type: 'Bot' }, 'major'],
  ])('should %s', async (_case, editor, expectedBump) => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const approving = serializeManifest({ ...baseManifest, overrideLabels: ['bump:major'] });
    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:major']),
      pullRequests: { 99: { body: '', labels: [] } },
      comments: [{ id: 5, prNumber: 99, body: approving, editor }],
    });
    vi.spyOn(forge, 'listLabelEvents').mockRejectedValue(new Error('502 Bad Gateway'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBe(expectedBump);
    const edited = logged.mock.calls.some(([line]) =>
      String(line).includes("release manifest on #99 was last edited by 'rando'"),
    );
    expect(edited).toBe(editor.login === 'rando');
    expect(forge.createdComments.some((c) => c.body.startsWith('<!-- releasekit-manifest -->'))).toBe(false);
    expect(forge.updatedComments.map((c) => c.commentId)).toContain(5);
    expect((await forge.getAuthoredBody('IC_5')).editor).toEqual({ login: 'github-actions[bot]', type: 'Bot' });
  });

  it('should restore an authorized label that an unauthorized actor removed (unlabeled)', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({
      standingPR: openStandingPR(99, ['release', 'area:ci']),
      pullRequests: { 99: { body: '', labels: [] } },
      actorPermissions: { 'admin-user': 'admin', rando: 'write' },
      labelEvents: {
        99: [labelEvent('labeled', 'bump:major', 'admin-user'), labelEvent('unlabeled', 'bump:major', 'rando')],
      },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, overrideLabels: ['bump:major'] }) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBe('major');
    const lastSetLabels = forge.setLabelsCalls.at(-1)?.labels ?? [];
    expect(lastSetLabels).toContain('bump:major');
    expect(lastSetLabels).toContain('area:ci');
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-label-denied -->')).toBe(true);
  });

  it('should honour an authorized actor’s release label', async () => {
    await withAuthz();
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    await mockForge({
      standingPR: openStandingPR(99, ['release', 'bump:major']),
      pullRequests: { 99: { body: '', labels: [] } },
      actorPermissions: { 'admin-user': 'admin' },
      labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'admin-user')] },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string };
    expect(writeCall.bump).toBe('major');
  });

  const channelWriteOutput = async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
  };

  it('should honour an authorized actor’s channel toggle', async () => {
    await withAuthzChannel();
    await channelWriteOutput();
    const { runVersionStep } = await import('../../src/steps.js');

    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: channelBody(true), labels: [] } }, // rk-pre ticked on @scope/b
      authoredBodies: editedBy('admin-user', channelBody(true)),
      actorPermissions: { 'admin-user': 'admin' },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { prereleaseScope?: string[] };
    expect(writeCall.prereleaseScope).toEqual(['@scope/b']);
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(false);
  });

  it('should ignore an unauthorized actor’s channel toggle (manifest stays authoritative) and post a notice', async () => {
    await withAuthzChannel();
    await channelWriteOutput();
    const { runVersionStep } = await import('../../src/steps.js');

    // The body ticks rk-pre on @scope/b; the manifest records no prerelease.
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: channelBody(true), labels: [] } },
      authoredBodies: editedBy('rando', channelBody(true)),
      actorPermissions: { rando: 'write' },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, schemaVersion: 2 }) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { prereleaseScope?: string[] };
    expect(writeCall.prereleaseScope).toBeUndefined();
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(true);
  });

  it('should re-apply the manifest’s approved channel for an unauthorized actor', async () => {
    await withAuthzChannel();
    await channelWriteOutput();
    const { runVersionStep } = await import('../../src/steps.js');

    // The manifest approved @scope/b as a prerelease; the body has it unticked.
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: channelBody(false), labels: [] } },
      authoredBodies: editedBy('rando', channelBody(false)),
      actorPermissions: { rando: 'write' },
      comments: [
        {
          id: 5,
          prNumber: 99,
          body: serializeManifest({ ...baseManifest, schemaVersion: 2, prereleased: ['@scope/b'] }),
        },
      ],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { prereleaseScope?: string[] };
    expect(writeCall.prereleaseScope).toEqual(['@scope/b']);
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(true);
  });

  it('should not post a channel-denied notice when an unauthorized edit leaves the toggles unchanged', async () => {
    await withAuthzChannel();
    await channelWriteOutput();
    const { runVersionStep } = await import('../../src/steps.js');

    // The body's rk-pre tick matches the manifest, so the edit was elsewhere (e.g. the notes region).
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: channelBody(true), labels: [] } },
      authoredBodies: editedBy('rando', channelBody(true)),
      actorPermissions: { rando: 'write' },
      comments: [
        {
          id: 5,
          prNumber: 99,
          body: serializeManifest({ ...baseManifest, schemaVersion: 2, prereleased: ['@scope/b'] }),
        },
      ],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { prereleaseScope?: string[] };
    expect(writeCall.prereleaseScope).toEqual(['@scope/b']);
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(false);
  });

  it('should leave channel toggles unreconciled when the feature is disabled', async () => {
    // Authorization set but channelToggle off: a body toggle can't drive the write regardless of actor.
    await withAuthz();
    await channelWriteOutput();
    const { runVersionStep } = await import('../../src/steps.js');

    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: channelBody(true), labels: [] } },
      authoredBodies: editedBy('rando', channelBody(true)),
      actorPermissions: { rando: 'write' },
      comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, schemaVersion: 2 }) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { prereleaseScope?: string[] };
    expect(writeCall.prereleaseScope).toBeUndefined();
    expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(false);
  });

  describe.each([
    ['a push', 'push', {}],
    ['a schedule', 'schedule', {}],
    ['an authorized actor’s label', 'pull_request', { action: 'labeled', sender: actor('admin-user') }],
    ['an authorized actor’s edit', 'pull_request', { action: 'edited', sender: actor('admin-user') }],
  ])('in a run started by %s', (_trigger, eventName, payload) => {
    const run = async (seed: FakeForgeSeed) => {
      await withAuthz();
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(JSON.stringify(payload));
      process.env.GITHUB_EVENT_NAME = eventName;
      process.env.GITHUB_EVENT_PATH = '/event.json';
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = {
        ...createMockVersionOutput([
          { packageName: '@scope/a', newVersion: '1.1.0' },
          { packageName: '@scope/b', newVersion: '2.0.0' },
        ]),
        strategy: 'async' as const,
      };
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mockForge({
        standingPR: openStandingPR(99, ['release', 'bump:major']),
        pullRequests: { 99: { body: selectionBody(), labels: [] } },
        actorPermissions: { 'admin-user': 'admin', rando: 'write' },
        comments: [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, deselected: [] }) }],
        ...seed,
      });
      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });
      const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { bump?: string; exclude?: string[] };
      const notices = forge.upsertedComments.map((c) => c.marker);
      return { forge, writeCall, notices };
    };

    it('should revert an unauthorized actor’s untick and release label, with notices', async () => {
      const { forge, writeCall, notices } = await run({
        authoredBodies: editedBy('rando', selectionBody()),
        labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'rando')] },
      });

      expect(writeCall.exclude).toEqual([]);
      expect(writeCall.bump).toBeUndefined();
      expect(forge.setLabelsCalls.at(-1)?.labels).not.toContain('bump:major');
      expect(notices).toEqual(
        expect.arrayContaining(['<!-- releasekit-selection-denied -->', '<!-- releasekit-label-denied -->']),
      );
    });

    it('should revert an unauthorized actor’s untick that a bot edited after', async () => {
      const { writeCall, notices } = await run({ authoredBodies: editedBy(['rando', BOT.login], selectionBody()) });

      expect(writeCall.exclude).toEqual([]);
      expect(notices).toContain('<!-- releasekit-selection-denied -->');
    });

    it('should honour an authorized actor’s untick and release label', async () => {
      const { writeCall, notices } = await run({
        authoredBodies: editedBy('admin-user', selectionBody()),
        labelEvents: { 99: [labelEvent('labeled', 'bump:major', 'admin-user')] },
      });

      expect(writeCall.exclude).toEqual(['@scope/b']);
      expect(writeCall.bump).toBe('major');
      expect(notices).not.toContain('<!-- releasekit-selection-denied -->');
      expect(notices).not.toContain('<!-- releasekit-label-denied -->');
    });
  });

  it('should never honour a residual selection region in a sync release', async () => {
    // A repo that switched to sync may carry a leftover selection region. Sync ships atomically, so a
    // stale deselection must NOT narrow it into a partial release.
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '1.1.0' },
      ]),
      strategy: 'sync' as const,
    };
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const priorBody = [
      '<!-- releasekit-selection -->',
      '',
      '- [ ] `@scope/b` → 1.1.0 <!-- rk-sel:@scope/b -->',
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');
    await mockForge({ standingPR: openStandingPR(99), pullRequests: { 99: { body: priorBody, labels: [] } } });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const writeCall = vi.mocked(runVersionStep).mock.calls[1]?.[0] as { exclude?: string[] };
    expect(writeCall.exclude).toEqual([]);
  });

  it('should bypass the initial skip-pattern guard on a pull_request label event', async () => {
    // A label event checks out the standing PR's release-prep commit, which the first guard would noop on; the
    // post-reset guard (not bypassed for label runs) sees a normal commit. Keying the subject on `resetTo` keeps
    // this correct whether or not the bypassed first guard reads HEAD.
    vi.spyOn(fakeGit, 'log').mockImplementation(async (opts) => {
      if (opts.format === '%s') {
        return fakeGit.resetTo.length > 0 ? 'feat: something (#320)' : 'chore: release preparation';
      }
      return '';
    });

    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ action: 'labeled' }));
    const prevName = process.env.GITHUB_EVENT_NAME;
    const prevPath = process.env.GITHUB_EVENT_PATH;
    process.env.GITHUB_EVENT_NAME = 'pull_request';
    process.env.GITHUB_EVENT_PATH = '/event.json';

    try {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      await mockForge({ standingPR: openStandingPR(99) });

      const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(result.action).not.toBe('noop');
    } finally {
      if (prevName === undefined) {
        delete process.env.GITHUB_EVENT_NAME;
      } else {
        process.env.GITHUB_EVENT_NAME = prevName;
      }
      if (prevPath === undefined) {
        delete process.env.GITHUB_EVENT_PATH;
      } else {
        process.env.GITHUB_EVENT_PATH = prevPath;
      }
    }
  });

  it('should return noop when no releasable changes found and no existing PR', async () => {
    const { runVersionStep } = await import('../../src/steps.js');
    vi.mocked(runVersionStep).mockResolvedValue(
      createMockVersionOutput([]) as unknown as Awaited<ReturnType<typeof runVersionStep>>,
    );

    await mockForge({ standingPR: null });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result.action).toBe('noop');
  });

  it('should close existing PR when no releasable changes', async () => {
    const { runVersionStep } = await import('../../src/steps.js');
    vi.mocked(runVersionStep).mockResolvedValue(
      createMockVersionOutput([]) as unknown as Awaited<ReturnType<typeof runVersionStep>>,
    );

    const forge = await mockForge({ standingPR: openStandingPR(10) });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result.action).toBe('closed');
    expect(result.prNumber).toBe(10);
    expect(forge.updatedPullRequests).toContainEqual(
      expect.objectContaining({ prNumber: 10, changes: expect.objectContaining({ state: 'closed' }) }),
    );
  });

  it('should close (not render ****) when the write step recomputes to an empty release set', async () => {
    // Reconcile-race: the dry run sees updates (guard passes), but a release landing on base mid-run
    // makes the write step recompute to 0 publishable updates.
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const withUpdates = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    const empty = createMockVersionOutput([]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(withUpdates as unknown as Awaited<ReturnType<typeof runVersionStep>>) // dry run
      .mockResolvedValueOnce(empty as unknown as Awaited<ReturnType<typeof runVersionStep>>); // write step
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: openStandingPR(42) });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
      reconcile: true,
    });

    expect(result.action).toBe('closed');
    expect(forge.updatedPullRequests).toContainEqual(
      expect.objectContaining({ prNumber: 42, changes: expect.objectContaining({ state: 'closed' }) }),
    );
    expect(forge.updatedPullRequests.some((u) => u.changes.body !== undefined)).toBe(false);
  });

  it('should create a new PR when no existing standing PR', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result.action).toBe('created');
    expect(result.prNumber).toBe(42);
    expect(forge.createdPullRequests).toHaveLength(1);
  });

  it('should default the PR title to the release tag in sync mode', async () => {
    const { loadConfig } = await import('@releasekit/config');
    const configWithoutTitle = {
      ...defaultConfig,
      ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, title: undefined } },
    };
    vi.mocked(loadConfig).mockReturnValue(configWithoutTitle as unknown as ReturnType<typeof loadConfig>);

    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([]),
      strategy: 'sync',
      updates: [
        { packageName: 'my-monorepo', newVersion: '1.2.3', filePath: 'package.json', isRoot: true },
        { packageName: '@scope/core', newVersion: '1.2.3', filePath: 'packages/core/package.json' },
      ],
      tags: ['v1.2.3'],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(forge.createdPullRequests[0]).toEqual(expect.objectContaining({ title: 'chore: release v1.2.3' }));
  });

  describe('release commit and PR title', () => {
    async function runWithTitle(
      title: string | undefined,
      skipPatterns: string[],
      standingPR: ReturnType<typeof openStandingPR> | null = null,
      git: Record<string, unknown> = {},
    ) {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ...defaultConfig,
        git: { ...defaultConfig.git, ...git },
        ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, title } },
        release: { ci: { skipPatterns } },
      } as unknown as ReturnType<typeof loadConfig>);
      setupGit({ status: ' M package.json' });

      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        strategy: 'sync',
        tags: ['v1.2.3'],
      };
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mockForge({ standingPR });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const warnings = logged.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes('Standing PR') || line.includes('skipPatterns'));
      return { forge, warnings };
    }

    it('should commit with the PR title when the skip patterns match it, without a warning', async () => {
      const { warnings } = await runWithTitle(undefined, ['chore: release ']);

      expect(fakeGit.committed.map((c) => c.message)).toEqual(['chore: release v1.2.3']);
      expect(warnings).toEqual([]);
    });

    it.each([
      [
        'a fixed subject when the PR title matches no skip pattern',
        'Next release',
        ['chore: release '],
        'chore: release preparation',
        'matches no release.ci.skipPatterns entry',
      ],
      [
        'a fixed subject when the PR title carries a CI-skip marker',
        'chore: release v1.2.3 [skip ci]',
        ['chore: release '],
        'chore: release preparation',
        'carries a CI-skip marker',
      ],
      [
        'the PR title when the skip patterns match neither it nor the fixed subject',
        undefined,
        ['ci:'],
        'chore: release v1.2.3',
        'triggers another update',
      ],
      [
        'the PR title when there are no skip patterns',
        undefined,
        [],
        'chore: release v1.2.3',
        'triggers another update',
      ],
      [
        'a fixed subject when a custom title carries a CI-skip marker',
        'Release v1.2.3 [skip ci]',
        ['Release '],
        'chore: release preparation',
        'carries a CI-skip marker',
      ],
    ])('should title the release commit and PR with %s', async (_label, title, skipPatterns, expected, warning) => {
      const { forge, warnings } = await runWithTitle(title, skipPatterns);

      expect(fakeGit.committed.map((c) => c.message)).toEqual([expected]);
      expect(forge.createdPullRequests[0]?.title).toBe(expected);
      expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining(warning)]));
    });

    it('should retitle an existing standing PR with the same subject as the commit', async () => {
      const { forge } = await runWithTitle('Next release', ['chore: release '], openStandingPR(99));

      expect(fakeGit.committed.map((c) => c.message)).toEqual(['chore: release preparation']);
      expect(forge.updatedPullRequests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            prNumber: 99,
            changes: expect.objectContaining({ title: 'chore: release preparation' }),
          }),
        ]),
      );
    });

    it.each([
      [true, { skipHooks: true }],
      [false, {}],
    ])('should pass skipHooks %s from git config to the release commit', async (expected, git) => {
      await runWithTitle(undefined, ['chore: release '], null, git);

      expect(fakeGit.committed.map((c) => c.skipHooks)).toEqual([expected]);
    });
  });

  it('should exclude the root lockstep bump from ${count} and the PR body publish table', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([]),
      strategy: 'sync',
      updates: [
        { packageName: 'my-monorepo', newVersion: '1.2.3', filePath: 'package.json', isRoot: true },
        { packageName: '@scope/core', newVersion: '1.2.3', filePath: 'packages/core/package.json' },
        { packageName: '@scope/utils', newVersion: '1.2.3', filePath: 'packages/utils/package.json' },
      ],
      tags: ['v1.2.3'],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    // Configured title template counts publishable packages only (root excluded)
    expect(forge.createdPullRequests[0]).toEqual(expect.objectContaining({ title: 'chore: release 2 package(s)' }));

    const body = forge.createdPullRequests[0]?.body;
    expect(body).toContain('Merging this PR will publish **v1.2.3**:');
    expect(body).toContain('- `@scope/core`');
    expect(body).toContain('- `@scope/utils`');
    expect(body).not.toContain('my-monorepo');
  });

  it('should co-locate a per-row changelog with the package row and add a flat deduped footer', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '1.2.3',
          previousVersion: '1.2.2',
          revisionRange: 'v1.2.2..HEAD',
          repoUrl: null,
          entries: [
            { type: 'feat', description: 'Add new widget' },
            { type: 'fix', description: 'Fix broken export' },
          ],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).not.toContain('### Changelog');
    expect(body).not.toContain('@scope/core — 1.2.2 → 1.2.3');
    const rowIdx = body.indexOf('- [x] `@scope/core` → 1.2.3');
    const perRowIdx = body.indexOf('<details><summary>Changelog (2 entries)</summary>');
    expect(rowIdx).toBeGreaterThanOrEqual(0);
    expect(perRowIdx).toBeGreaterThan(rowIdx);
    expect(body).toContain('#### Added');
    expect(body).toContain('Add new widget');
    expect(body).toContain('#### Fixed');
    expect(body).toContain('Fix broken export');
    // The combined footer is on by default.
    expect(body).toContain('<details><summary>Show all changes (2 changes, de-duplicated)</summary>');
    expect(body.indexOf('Show all changes')).toBeGreaterThan(perRowIdx);
  });

  it('should de-duplicate a shared change across packages once in the combined footer', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const shared = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'Patch the shared serializer' };
    const versionOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '1.1.0' },
      ]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/a',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [shared],
        },
        {
          packageName: '@scope/b',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [shared],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    const footerStart = body.indexOf('Show all changes');
    const footer = body.slice(footerStart);
    const occurrences = footer.split('Patch the shared serializer').length - 1;
    expect(occurrences).toBe(1);
    expect(footer).toContain('_(a, b)_');
  });

  it('should lead the per-row changelog and the footer with breaking changes, even from a demoted scope', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '2.0.0' }]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '2.0.0',
          previousVersion: '1.2.2',
          revisionRange: 'v1.2.2..HEAD',
          repoUrl: null,
          entries: [
            { type: 'fix', description: 'Fix broken export' },
            { type: 'changed', description: 'Bump lodash', scope: 'deps' },
            { type: 'changed', description: 'Require node 22', scope: 'deps', breaking: true },
          ],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    const footerStart = body.indexOf('Show all changes');
    for (const pane of [body.slice(0, footerStart), body.slice(footerStart)]) {
      const breaking = pane.indexOf('#### Breaking');
      expect(breaking).toBeGreaterThanOrEqual(0);
      expect(pane.indexOf('- **deps**: Require node 22')).toBeGreaterThan(breaking);
      expect(pane.indexOf('- **deps**: Require node 22')).toBeLessThan(pane.indexOf('#### Fixed'));
      expect(pane.indexOf('#### Dependencies & version bumps')).toBeGreaterThan(pane.indexOf('Fix broken export'));
      expect(pane.split('Require node 22').length - 1).toBe(1);
    }
  });

  it('should omit the combined footer when ci.standingPr.combinedChangelogFooter is false', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValueOnce({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, combinedChangelogFooter: false } },
      git: { branch: 'main' },
      release: { ci: { skipPatterns: ['chore: release '] } },
      version: { sync: false },
    } as unknown as ReturnType<typeof loadConfig>);
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '1.2.3',
          previousVersion: '1.2.2',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'feat', description: 'Add new widget' }],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    // No shared entries to home, so no project-wide block either.
    expect(body).not.toContain('Show all changes');
    expect(body).not.toContain('Show project-wide changes');
    expect(body).toContain('<details><summary>Changelog (1 entry)</summary>');
  });

  function mixedChannelOutput() {
    return {
      dryRun: false,
      strategy: 'async' as const,
      updates: [
        {
          packageName: '@scope/a',
          newVersion: '1.2.0',
          filePath: 'packages/a/package.json',
          channel: 'stable' as const,
          previousVersion: 'v1.1.0',
        },
        {
          packageName: '@scope/b',
          newVersion: '1.0.0-next.1',
          filePath: 'packages/b/package.json',
          channel: 'prerelease' as const,
          previousVersion: 'v1.0.0-next.0',
        },
      ],
      changelogs: [
        {
          packageName: '@scope/a',
          version: '1.2.0',
          previousVersion: 'v1.1.0',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'feat', description: 'A feature' }],
        },
        {
          packageName: '@scope/b',
          version: '1.0.0-next.1',
          previousVersion: 'v1.0.0-next.0',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'fix', description: 'B fix' }],
        },
      ],
      tags: ['@scope/a@v1.2.0', '@scope/b@v1.0.0-next.1'],
      commitMessage: 'chore: release 2 package(s)',
      sharedEntries: [],
    };
  }

  it('should render the release summary line and omit the version-summary table by default', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = mixedChannelOutput();
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).toContain('**2 packages** will publish — 1 stable · 1 prerelease · 2 changes. No major bumps.');
    expect(body).not.toContain('Version summary (');
  });

  it('should render the version-summary table when ci.standingPr.summaryTable is true', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValueOnce({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, summaryTable: true } },
      git: { branch: 'main' },
      release: { ci: { skipPatterns: ['chore: release '] } },
      version: { sync: false },
    } as unknown as ReturnType<typeof loadConfig>);
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = mixedChannelOutput();
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    const tableIdx = body.indexOf('<details><summary>Version summary (2 packages)</summary>');
    expect(tableIdx).toBeGreaterThanOrEqual(0);
    expect(body).toContain('| Package | Current | Next | Bump | Tag |');
    expect(body).toContain('| `@scope/a` | 1.1.0 | 1.2.0 | minor | latest |');
    expect(body).toContain('| `@scope/b` | 1.0.0-next.0 | 1.0.0-next.1 | prerelease | next |');
    expect(tableIdx).toBeLessThan(body.indexOf('- [x] `@scope/a`'));
  });

  it('should always render the combined changelog in sync mode even when the footer is disabled', async () => {
    // Sync releases carry no per-row changelogs, so the footer is the only changelog surface - the
    // gate must not strip it, or merging the PR would publish with the changelog gone from the body.
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValueOnce({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, combinedChangelogFooter: false } },
      git: { branch: 'main' },
      release: { ci: { skipPatterns: ['chore: release '] } },
    } as unknown as ReturnType<typeof loadConfig>);
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'sync' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '1.2.3',
          previousVersion: '1.2.2',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'feat', description: 'Sync-only feature' }],
        },
      ],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).toContain('Show all changes');
    expect(body).toContain('Sync-only feature');
  });

  it('should still surface project-wide shared entries when the footer is disabled in non-sync mode', async () => {
    // Shared (project-wide) entries have no per-row home, so disabling the footer must not drop them.
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValueOnce({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, combinedChangelogFooter: false } },
      git: { branch: 'main' },
      release: { ci: { skipPatterns: ['chore: release '] } },
      version: { sync: false },
    } as unknown as ReturnType<typeof loadConfig>);
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/core',
          version: '1.2.3',
          previousVersion: '1.2.2',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'feat', description: 'Per-package change' }],
        },
      ],
      sharedEntries: [{ type: 'fix', description: 'Project-wide CI fix' }],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body ?? '';
    expect(body).not.toContain('Show all changes');
    expect(body).toContain('Show project-wide changes (1 change)');
    expect(body).toContain('Project-wide CI fix');
    expect(body).toContain('<details><summary>Changelog (1 entry)</summary>');
    expect(body).toContain('Per-package change');
  });

  it('should grey a held-back row’s changelog and exclude it from the combined footer', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const dryOutput = {
      ...createMockVersionOutput([
        { packageName: '@scope/a', newVersion: '1.1.0' },
        { packageName: '@scope/b', newVersion: '2.0.0' },
      ]),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/a',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'feat', description: 'Ship A feature' }],
        },
        {
          packageName: '@scope/b',
          version: '2.0.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'fix', description: 'Fix B bug' }],
        },
      ],
    };
    // The write run excludes the held-back package (@scope/b), mirroring the engine's `exclude`.
    const writeOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/a', newVersion: '1.1.0' }]),
      strategy: 'async' as const,
      changelogs: [dryOutput.changelogs[0]],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(dryOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(writeOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const priorBody = [
      '<!-- releasekit-selection -->',
      '',
      '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
      '- [ ] `@scope/b` → 2.0.0 <!-- rk-sel:@scope/b -->',
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: priorBody, labels: [] } },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.updatedPullRequests[0]?.changes.body ?? '';
    expect(body).toContain('<s>Changelog (1 entry)</s> — held back');
    const footer = body.slice(body.indexOf('Show all changes'));
    expect(footer).toContain('Ship A feature');
    expect(footer).not.toContain('Fix B bug');
  });

  it.each([
    {
      cause: 'a package with no record entry',
      previousVersion: null,
      revisionRange: 'HEAD',
      action: 'first-release' as const,
      hint: ' No entry in `releasekit.versions.json`, so the changelog spans the entire git history: `@scope/core`. Add one to scope it.',
    },
    {
      cause: 'a graduation',
      previousVersion: '0.9.0',
      revisionRange: 'abc123..HEAD',
      action: 'graduated' as const,
      hint: " A graduating package's changelog covers its whole prerelease cycle.",
    },
    {
      cause: 'a long release',
      previousVersion: '0.9.0',
      revisionRange: 'abc123..HEAD',
      action: 'bumped' as const,
      hint: '',
    },
  ])("should truncate a held-back changelog over GitHub's limit, and explain $cause", async (row) => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const entries = (length: number) =>
      Array.from({ length }, (_, i) => ({
        type: 'added',
        description: `feature number ${i} with some descriptive text to pad the changelog body length`,
      }));
    const dryBase = createMockVersionOutput([
      { packageName: '@scope/a', newVersion: '1.1.0' },
      { packageName: '@scope/core', newVersion: '1.0.0' },
    ]);
    const dryOutput = {
      ...dryBase,
      updates: dryBase.updates.map((u) => (u.packageName === '@scope/core' ? { ...u, action: row.action } : u)),
      strategy: 'async' as const,
      changelogs: [
        {
          packageName: '@scope/a',
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: '',
          repoUrl: null,
          entries: [{ type: 'added', description: 'Ship A feature' }],
        },
        {
          packageName: '@scope/core',
          version: '1.0.0',
          previousVersion: row.previousVersion,
          revisionRange: row.revisionRange,
          repoUrl: null,
          entries: entries(4000),
        },
      ],
    };
    // Held back, so the body shows its changelog but the manifest doesn't carry it.
    const writeOutput = {
      ...createMockVersionOutput([{ packageName: '@scope/a', newVersion: '1.1.0' }]),
      strategy: 'async' as const,
      changelogs: [dryOutput.changelogs[0]],
    };
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(dryOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(writeOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const priorBody = [
      '<!-- releasekit-selection -->',
      '',
      '- [x] `@scope/a` → 1.1.0 <!-- rk-sel:@scope/a -->',
      '- [ ] `@scope/core` → 1.0.0 <!-- rk-sel:@scope/core -->',
      '',
      '<!-- releasekit-selection-end -->',
    ].join('\n');
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      pullRequests: { 99: { body: priorBody, labels: [] } },
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.updatedPullRequests[0]?.changes.body ?? '';
    // Assert against the module's cap (well under GitHub's 65,536), so a truncation that leaks into
    // the 64,001–65,535 safety margin still fails the test.
    expect(body.length).toBeLessThanOrEqual(STANDING_PR_BODY_CAP);
    expect(body).toContain('Changelog truncated');
    expect(body).toContain(`complete changelog is in its \`CHANGELOG.md\`.${row.hint}\n`);
    // The selection region above the changelog is preserved so the PR is still usable.
    expect(body).toContain('- [ ] `@scope/core` → 1.0.0');
  });

  describe("the manifest's size", () => {
    function sharedPackageOutput(packages: number, ownEntries: number) {
      const shared = Array.from({ length: 40 }, (_, i) => ({
        id: `s${String(i).padStart(11, '0')}`,
        type: 'fixed',
        description: `fix shared utility behaviour number ${i}`,
        scope: 'shared',
        sharedPackage: true,
      }));
      const base = createMockVersionOutput(
        Array.from({ length: packages }, (_, i) => ({ packageName: `@scope/pkg-${i}`, newVersion: '1.1.0' })),
      );
      return {
        ...base,
        strategy: 'async' as const,
        sharedEntries: shared,
        changelogs: base.updates.map((u, n) => ({
          packageName: u.packageName,
          version: u.newVersion,
          previousVersion: '1.0.0',
          revisionRange: `${u.packageName}@v1.0.0..HEAD`,
          repoUrl: null,
          entries: Array.from({ length: ownEntries }, (_, i) => ({
            id: `${String(n).padStart(6, '0')}${String(i).padStart(6, '0')}`,
            type: 'added',
            description: `add a feature to ${u.packageName} with some text to pad it out, number ${i}`,
          })),
          sharedPackageEntries: shared,
        })),
      };
    }

    async function update(versionOutput: ReturnType<typeof sharedPackageOutput>, seed: FakeForgeSeed = {}) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mockForge({ standingPR: null, ...seed });
      const run = runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });
      return { forge, run };
    }

    it('should store each shared-package entry once and parse back to the same version output', async () => {
      const versionOutput = sharedPackageOutput(20, 1);
      const { forge, run } = await update(versionOutput);
      await run;

      const comment = forge.upsertedComments.findLast((c) => c.marker === MANIFEST_MARKER)?.body as string;
      const stored = decodeManifestComment(comment);
      expect(stored.sharedPackageEntryPool).toEqual(versionOutput.sharedEntries);
      // Once in the pool and once in sharedEntries, not once per changelog.
      expect(JSON.stringify(stored).split('fix shared utility behaviour number 0"').length - 1).toBe(2);
      expect(parseManifest(comment).versionOutput).toEqual(versionOutput);
    });

    it('should fit a manifest of about 100k characters of JSON in the comment', async () => {
      const versionOutput = sharedPackageOutput(20, 34);
      const { forge, run } = await update(versionOutput);
      await run;

      const comment = forge.upsertedComments.findLast((c) => c.marker === MANIFEST_MARKER)?.body as string;
      expect(JSON.stringify(decodeManifestComment(comment)).length).toBeGreaterThan(100_000);
      expect(comment.length).toBeLessThan(65_536);
      expect(parseManifest(comment).versionOutput).toEqual(versionOutput);
    });

    it('should fail before pushing when it would compress to fit but be too large to publish', async () => {
      const output = sharedPackageOutput(2, 1);
      for (const entry of output.changelogs.flatMap((cl) => cl.entries)) {
        entry.description = 'a'.repeat(1_000_000);
      }
      const { run } = await update(output);

      await expect(run).rejects.toThrow(
        /^Release manifest is \d+ bytes before compression, over the 1000000-byte limit/,
      );
      expect(fakeGit.pushed).toEqual([]);
    });

    describe("when it's over GitHub's comment limit", () => {
      // Hashes, as repetitive text would compress to fit.
      function oversizedOutput() {
        const output = sharedPackageOutput(20, 40);
        for (const entry of output.changelogs.flatMap((cl) => cl.entries)) {
          entry.description = createHash('sha512').update(entry.id).digest('hex');
        }
        return output;
      }

      it('should fail before pushing or opening a PR', async () => {
        const { forge, run } = await update(oversizedOutput());

        await expect(run).rejects.toThrow(
          /^Release manifest comment is \d+ characters, too long for GitHub's 65536-character comment limit\. Largest parts, in characters of JSON before compression: changelog @scope\/pkg-\d+ \(\d+\)/,
        );
        expect(fakeGit.pushed).toEqual([]);
        expect(forge.createdPullRequests).toEqual([]);
        expect(forge.upsertedComments).toEqual([]);
      });

      it('should say why on the standing PR, and clear that once an update succeeds', async () => {
        const failed = await update(oversizedOutput(), { standingPR: openStandingPR(99) });
        await expect(failed.run).rejects.toThrow(/comment limit/);

        const notice = failed.forge.upsertedComments.at(-1);
        expect(notice).toMatchObject({ prNumber: 99, marker: '<!-- releasekit-update-failed -->' });
        expect(notice?.body).toContain("too long for GitHub's 65536-character comment limit");
        expect(fakeGit.pushed).toEqual([]);

        const next = await update(sharedPackageOutput(2, 1), {
          standingPR: openStandingPR(99),
          comments: [{ id: 5, prNumber: 99, body: notice?.body ?? '', user: BOT }],
        });
        await next.run;

        expect((await next.forge.findComment(99, '<!-- releasekit-update-failed -->'))?.body).toContain('up to date');
      });
    });
  });

  it('should omit the ### Changelog section when all updates are sync-bumped (no entries)', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const body = forge.createdPullRequests[0]?.body;
    expect(body).not.toContain('### Changelog');
    expect(body).toContain('@scope/core');
    expect(body).toContain('1.2.3');
  });

  describe('partial-publish supersede warning on the next standing PR', () => {
    function failureReportBody() {
      const versionOutput = {
        ...createMockVersionOutput([
          { packageName: '@scope/core', newVersion: '0.24.0' },
          { packageName: '@scope/utils', newVersion: '0.24.0' },
        ]),
      } as unknown as Parameters<typeof renderFailureReport>[0]['versionOutput'];
      return renderFailureReport({
        versionOutput,
        publishOutput: {
          dryRun: false,
          git: { committed: true, tags: [], pushed: false },
          npm: [
            {
              packageName: '@scope/core',
              updatePackageName: '@scope/core',
              version: '0.24.0',
              registry: 'npm',
              success: true,
              skipped: false,
            },
            {
              packageName: '@scope/utils',
              updatePackageName: '@scope/utils',
              version: '0.24.0',
              registry: 'npm',
              success: false,
              skipped: false,
              reason: 'npm 403',
            },
          ],
          cargo: [],
          verification: [],
          githubReleases: [],
          publishSucceeded: false,
        },
        failedStage: 'npm-publish',
        errorMessage: 'npm 403',
        recovery: { mode: 'standing-pr', standingPrNumber: 7 },
      });
    }

    it('should include the warning when the latest merged standing PR has an unresolved failure', async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.25.0' }]);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      // No open standing PR (creates a new one); the most-recently-merged standing PR (#7) carries an
      // unresolved failure-report comment.
      const forge = await mockForge({
        standingPR: null,
        recentlyClosedPRs: [{ number: 7, mergedAt: '2026-01-01T00:00:00Z' }],
        comments: [{ id: 1, body: failureReportBody() }],
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.createdPullRequests[0]?.body;
      expect(body).toContain('partially published');
      expect(body).toContain('1/2 packages');
      expect(body).toContain('#7');
    });

    it('should say to restore the record after a refused release that cannot be retried', async () => {
      mergedVersions = { '@scope/core': '0.24.0' };
      const forged = {
        ...baseManifest,
        versionOutput: createMockVersionOutput([{ packageName: '@scope/core', newVersion: '9.9.9' }]),
      };
      const forge = await mockForge({
        standingPR: null,
        recentlyClosedPRs: [{ number: 7, mergedAt: '2026-01-01T00:00:00Z' }],
        comments: [{ id: 1, prNumber: 7, body: serializeManifest(forged) }],
      });
      await expect(
        publishFromManifest(7, { projectDir: '/test', verbose: false, quiet: false, json: false }),
      ).rejects.toThrow(/does not match what was merged/);

      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue(
        createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.25.0' }]) as unknown as Awaited<
          ReturnType<typeof runVersionStep>
        >,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.createdPullRequests[0]?.body;
      expect(body).toContain('The publish of release v9.9.9 from the merged standing PR (#7) was refused');
      expect(body).toContain(
        'restore `releasekit.versions.json` and the changelogs to their state before that release',
      );
      expect(body).not.toContain('release:retry');
    });

    it('should omit the warning when the latest merged standing PR failure is resolved', async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.25.0' }]);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const resolved = renderResolvedReport(
        createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.24.0' }]) as unknown as Parameters<
          typeof renderResolvedReport
        >[0],
      );
      const forge = await mockForge({
        standingPR: null,
        recentlyClosedPRs: [{ number: 7, mergedAt: '2026-01-01T00:00:00Z' }],
        comments: [{ id: 1, body: resolved }],
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.createdPullRequests[0]?.body;
      expect(body).not.toContain('partially published');
    });

    it('should omit the warning when there is no merged standing PR', async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.25.0' }]);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const forge = await mockForge({ standingPR: null, recentlyClosedPRs: [] });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.createdPullRequests[0]?.body;
      expect(body).not.toContain('partially published');
    });

    async function updateWithFailureReport(report: {
      body: string;
      user?: { login: string; type: string };
      editor?: { login: string; type: string };
    }) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = withPackageChangelogs(
        createMockVersionOutput([{ packageName: '@scope/core', newVersion: '0.25.0' }]),
      );
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const labels = ['release', 'release:preview-notes'];
      const forge = await mockForge({
        standingPR: openStandingPR(99, labels),
        pullRequests: { 99: { body: renderNotesRegion({ '@scope/core': 'HUMAN NOTES' }), labels } },
        recentlyClosedPRs: [{ number: 7, mergedAt: '2026-01-01T00:00:00Z' }],
        comments: [{ id: 1, prNumber: 7, ...report }],
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      return { body, versionOutput };
    }

    function failureReport(labelJson: string): string {
      return [
        '<!-- releasekit-publish-failure -->',
        '<!-- releasekit-publish-failure-status: unresolved -->',
        `<!-- releasekit-publish-failure-data: {"label":${labelJson},"published":1,"total":2} -->`,
      ].join('\n');
    }

    it.each([
      ['a human', { login: 'attacker', type: 'User' }],
      ['a bot other than the one that opened the PR', { login: 'echo-app[bot]', type: 'Bot' }],
    ])('should ignore a failure report %s wrote', async (_who, user) => {
      const { body } = await updateWithFailureReport({ body: failureReport('"v9.9.9"'), user });

      expect(body).not.toContain('partially published');
    });

    it("should ignore the bot's failure report once someone else has edited it", async () => {
      const { body } = await updateWithFailureReport({
        body: failureReport('"v9.9.9"'),
        editor: { login: 'attacker', type: 'User' },
      });

      expect(body).not.toContain('partially published');
    });

    it('should keep a notes opener in the failure report’s label from capturing the notes region', async () => {
      // A literal ` -->` would end the data marker, so the forged label spells that space as a JSON escape.
      const { body, versionOutput } = await updateWithFailureReport({
        body: failureReport('"v0.24.0 <!-- releasekit-notes:@scope/core\\u0020-->"'),
      });

      expect(body).toContain(
        'Previous release v0.24.0 &lt;!-- releasekit-notes:\\@scope/core --> is partially published',
      );
      expect(extractNotesRegions(body, versionOutput)).toEqual({ '@scope/core': 'HUMAN NOTES' });
    });
  });

  it('should update existing PR when standing PR already exists', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: openStandingPR(99) });

    const result = await runStandingPRUpdate({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result.action).toBe('updated');
    expect(result.prNumber).toBe(99);
    expect(forge.updatedPullRequests).toContainEqual(expect.objectContaining({ prNumber: 99 }));
    expect(forge.createdPullRequests).toHaveLength(0);
  });

  it('should update manifest comment when existing manifest comment found on PR', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    // An existing manifest comment so the update path is taken.
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      comments: [{ id: 77, body: serializeManifest(baseManifest) }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(forge.updatedComments).toContainEqual(expect.objectContaining({ commentId: 77 }));
    expect(forge.createdComments.some((c) => c.body.includes(MANIFEST_MARKER))).toBe(false);
  });

  it('should return noop when package count is below minPackages threshold', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ...defaultConfig,
      ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, minPackages: 3 } },
    } as ReturnType<typeof loadConfig>);

    const { runVersionStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);

    const forge = await mockForge({ standingPR: null });

    const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result.action).toBe('noop');
    expect(forge.createdPullRequests).toHaveLength(0);
  });

  it('should close existing PR when package count is below minPackages threshold', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ...defaultConfig,
      ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, minPackages: 3 } },
    } as ReturnType<typeof loadConfig>);

    const { runVersionStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);

    const forge = await mockForge({ standingPR: openStandingPR(55) });

    const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result.action).toBe('closed');
    expect(result.prNumber).toBe(55);
    expect(forge.updatedPullRequests).toContainEqual(
      expect.objectContaining({ prNumber: 55, changes: expect.objectContaining({ state: 'closed' }) }),
    );
    expect(forge.createdComments).toContainEqual(
      expect.objectContaining({ body: expect.stringContaining('1 of 3 required') }),
    );
  });

  it('should post success status check when all gates are satisfied', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(forge.commitStatuses).toContainEqual(
      expect.objectContaining({
        sha: 'abc123',
        state: 'success',
        description: 'Ready to merge',
        context: 'releasekit/standing-pr',
      }),
    );
  });

  it('should preserve firstUpdatedAt from existing manifest across updates', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const originalTimestamp = '2024-01-15T08:00:00.000Z';
    const existingManifest = serializeManifest({
      ...baseManifest,
      schemaVersion: 2,
      firstUpdatedAt: originalTimestamp,
    });
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      comments: [{ id: 77, body: existingManifest }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const updateCall = forge.updatedComments.find((c) => c.body.includes(MANIFEST_MARKER));
    expect(updateCall).toBeDefined();
    const writtenManifest = parseManifest(updateCall?.body as string);
    expect(writtenManifest.firstUpdatedAt).toBe(originalTimestamp);
  });

  it('should use createdAt as firstUpdatedAt fallback when migrating from v1 manifest', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const v1Manifest = serializeManifest({ ...baseManifest, schemaVersion: 1 });
    const forge = await mockForge({
      standingPR: openStandingPR(99),
      comments: [{ id: 77, body: v1Manifest }],
    });

    await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const updateCall = forge.updatedComments.find((c) => c.body.includes(MANIFEST_MARKER));
    expect(updateCall).toBeDefined();
    const writtenManifest = parseManifest(updateCall?.body as string);
    expect(writtenManifest.firstUpdatedAt).toBe(baseManifest.createdAt);
  });

  it('should not fail update when status check post throws', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
      .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: null });
    vi.spyOn(forge, 'setCommitStatus').mockRejectedValue(new Error('API rate limit exceeded'));

    const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result.action).toBe('created');
    expect(result.prNumber).toBe(42);
  });

  it('should create only the ReleaseKit labels missing from the repo', async () => {
    const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
    const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
    vi.mocked(runVersionStep).mockResolvedValue(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

    const forge = await mockForge({ standingPR: openStandingPR(99), labelNames: ['release', 'Bump:Minor'] });

    const result = await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result.action).toBe('updated');
    const created = forge.createdLabels.map((l) => l.name);
    expect(created).toContain('bump:patch');
    expect(created).not.toContain('release');
    expect(created).not.toContain('bump:minor');
  });

  describe('standing-PR labels as overrides', () => {
    async function setupWithStandingPRLabels(labelNames: string[]) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const forge = await mockForge({ standingPR: openStandingPR(99, labelNames) });

      return { forge, runVersionStepMock: vi.mocked(runVersionStep) };
    }

    it('should pass bump:major from standing PR labels into version step', async () => {
      const { runVersionStepMock } = await setupWithStandingPRLabels(['release', 'bump:major']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ bump: 'major' });
      expect(runVersionStepMock.mock.calls[1]?.[0]).toMatchObject({ bump: 'major' });
    });

    it('should pass channel:prerelease from standing PR labels as prerelease override', async () => {
      const { runVersionStepMock } = await setupWithStandingPRLabels(['release', 'channel:prerelease']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ prerelease: true });
    });

    it('should compose bump:major + channel:prerelease into a premajor bump', async () => {
      const { runVersionStepMock } = await setupWithStandingPRLabels(['release', 'bump:major', 'channel:prerelease']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      // Composed so an already-prerelease package escalates a fresh line (premajor → 2.0.0-next.0)
      // rather than degrading to a prerelease increment.
      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ bump: 'premajor', prerelease: true });
      expect(runVersionStepMock.mock.calls[1]?.[0]).toMatchObject({ bump: 'premajor', prerelease: true });
    });

    it('should record the override labels in the manifest, excluding the marker label', async () => {
      const { forge } = await setupWithStandingPRLabels(['release', 'bump:major', 'channel:prerelease']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writes = [...forge.createdComments.map((c) => c.body), ...forge.updatedComments.map((c) => c.body)];
      const manifestWrite = writes.find((b) => b.includes(MANIFEST_MARKER));
      expect(manifestWrite).toBeDefined();
      const manifest = parseManifest(manifestWrite as string);
      expect(manifest.overrideLabels).toEqual(['bump:major', 'channel:prerelease']);
    });

    it('should record the base tip after the reset as the manifest baseSha, not the checked-out commit', async () => {
      const { forge } = await setupWithStandingPRLabels(['release']);
      const headSha = vi.spyOn(fakeGit, 'headSha').mockResolvedValue('pr-merge-commit');
      vi.spyOn(fakeGit, 'resetHard').mockImplementation(async () => {
        headSha.mockResolvedValue('base-tip');
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writes = [...forge.createdComments.map((c) => c.body), ...forge.updatedComments.map((c) => c.body)];
      const manifest = parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) as string);
      expect(manifest.baseSha).toBe('base-tip');
    });

    it('should record the pushed release-branch commit as the manifest headSha', async () => {
      const { forge } = await setupWithStandingPRLabels(['release']);
      const headSha = vi.spyOn(fakeGit, 'headSha').mockResolvedValue('base-tip');
      vi.spyOn(fakeGit, 'status').mockResolvedValue(' M package.json\n');
      vi.spyOn(fakeGit, 'commit').mockImplementation(async () => {
        headSha.mockResolvedValue('release-tip');
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writes = [...forge.createdComments.map((c) => c.body), ...forge.updatedComments.map((c) => c.body)];
      const manifest = parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) as string);
      expect(manifest.headSha).toBe('release-tip');
    });

    it('should drop the bump under release:graduate (graduation is bump-less, matching the SSOT)', async () => {
      const { runVersionStepMock } = await setupWithStandingPRLabels(['release', 'bump:major', 'release:graduate']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ stable: true });
      expect(runVersionStepMock.mock.calls[0]?.[0]?.bump).toBeUndefined();
    });

    it('should drop conflicting bump labels and posts pending status check', async () => {
      const { forge, runVersionStepMock } = await setupWithStandingPRLabels(['release', 'bump:patch', 'bump:major']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).not.toHaveProperty('bump', 'major');
      expect(runVersionStepMock.mock.calls[0]?.[0]?.bump).toBeUndefined();
      const lastStatus = forge.commitStatuses.at(-1);
      expect(lastStatus?.state).toBe('pending');
      expect(lastStatus?.description).toMatch(/Conflicting bump labels/);
    });

    it('should preserve maintainer-added labels in setLabels (union with configured labels)', async () => {
      const { forge } = await setupWithStandingPRLabels(['release', 'bump:major']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const lastSetLabels = forge.setLabelsCalls.at(-1);
      expect(lastSetLabels?.labels).toContain('release');
      expect(lastSetLabels?.labels).toContain('bump:major');
    });

    it('should default sync to true when not set in config, as the schema does', async () => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({ ...defaultConfig, version: undefined } as ReturnType<typeof loadConfig>);
      const { runVersionStepMock } = await setupWithStandingPRLabels([]);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ sync: true });
    });

    it('should inherit sync: false from version config when explicitly set', async () => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ...defaultConfig,
        version: { sync: false },
      } as ReturnType<typeof loadConfig>);
      const { runVersionStepMock } = await setupWithStandingPRLabels([]);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ sync: false });
    });
  });

  describe('per-package graduation', () => {
    // A mixed async standing PR: @scope/a stays on its stable line, @scope/b is a prerelease.
    const mixedOutput = (graduatedName?: string) => ({
      dryRun: false,
      strategy: 'async' as const,
      updates: [
        {
          packageName: '@scope/a',
          newVersion: graduatedName === '@scope/a' ? '1.0.0' : '1.0.1',
          filePath: 'packages/a/package.json',
          channel: 'stable' as const,
          action: graduatedName === '@scope/a' ? ('graduated' as const) : ('bumped' as const),
        },
        {
          packageName: '@scope/b',
          newVersion: graduatedName === '@scope/b' ? '2.0.0' : '2.0.0-next.2',
          filePath: 'packages/b/package.json',
          channel: graduatedName === '@scope/b' ? ('stable' as const) : ('prerelease' as const),
          action: graduatedName === '@scope/b' ? ('graduated' as const) : ('bumped' as const),
        },
      ],
      changelogs: [],
      tags: [],
      commitMessage: 'chore: release',
      sharedEntries: [],
    });

    async function setupGraduation(labels: string[], graduatedName?: string) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const output = mixedOutput(graduatedName);
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(output as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(output as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mockForge({ standingPR: openStandingPR(99, labels) });
      return { forge, runVersionStepMock: vi.mocked(runVersionStep) };
    }

    it('should pass a graduate:<package> label as the graduate set into both version runs', async () => {
      const { runVersionStepMock } = await setupGraduation(['release', 'graduate:@scope/b'], '@scope/b');

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ graduate: ['@scope/b'] });
      expect(runVersionStepMock.mock.calls[1]?.[0]).toMatchObject({ graduate: ['@scope/b'] });
      // Per-package graduation isn't the whole-batch graduate.
      expect(runVersionStepMock.mock.calls[0]?.[0]?.stable).toBeUndefined();
    });

    it('should record the graduated package in the manifest', async () => {
      const { forge } = await setupGraduation(['release', 'graduate:@scope/b'], '@scope/b');

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writes = [...forge.createdComments.map((c) => c.body), ...forge.updatedComments.map((c) => c.body)];
      const manifestWrite = writes.find((b) => b.includes(MANIFEST_MARKER));
      const manifest = parseManifest(manifestWrite as string);
      expect(manifest.graduated).toEqual(['@scope/b']);
    });

    it('should record the graduate:<package> label in the manifest overrideLabels (staleness guard)', async () => {
      const { forge } = await setupGraduation(['release', 'graduate:@scope/b'], '@scope/b');

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const writes = [...forge.createdComments.map((c) => c.body), ...forge.updatedComments.map((c) => c.body)];
      const manifest = parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) as string);
      expect(manifest.overrideLabels).toContain('graduate:@scope/b');
    });

    it('should let the whole-batch release:graduate win over per-package graduate labels', async () => {
      const { runVersionStepMock } = await setupGraduation(['release', 'release:graduate', 'graduate:@scope/b']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runVersionStepMock.mock.calls[0]?.[0]).toMatchObject({ stable: true });
      expect(runVersionStepMock.mock.calls[0]?.[0]?.graduate).toBeUndefined();
    });

    it('should create a graduate:<package> label for each prerelease package so it can be applied', async () => {
      const { forge } = await setupGraduation(['release']);

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(forge.createdLabels.some((l) => l.name === 'graduate:@scope/b')).toBe(true);
      expect(forge.createdLabels.some((l) => l.name === 'graduate:@scope/a')).toBe(false);
    });

    it('should name the offending graduate label in the conflict when it meets channel:prerelease', async () => {
      const { forge } = await setupGraduation(['release', 'graduate:@scope/b', 'channel:prerelease'], '@scope/b');

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const lastStatus = forge.commitStatuses.at(-1);
      expect(lastStatus?.state).toBe('pending');
      // The label name must survive the 140-char status truncation.
      expect(lastStatus?.description).toContain('graduate:@scope/b');
      expect(lastStatus?.description).toContain('channel:prerelease');
    });
  });

  describe('graduation rows', () => {
    interface Queued {
      packageName: string;
      newVersion: string;
      entries?: VersionChangelogEntry[];
      repoUrl?: string;
    }

    // Each run honours exclude, stable and graduate like the engine: a graduating prerelease lands on its stable base,
    // with or without queued changes; anything else releases only its queued change.
    const fakeEngine =
      (versions: Record<string, string>, queued: Queued[] = [], groups: Record<string, string[]> = {}) =>
      async (opts: ReleaseOptions) => {
        const excluded = new Set(opts.exclude ?? []);
        const scope = opts.graduate ?? [];
        const graduating = (name: string) => {
          const mates = Object.values(groups).find((members) => members.includes(name)) ?? [name];
          return !!opts.stable || mates.some((m) => scope.some((t) => matchesPackageTarget(m, t)));
        };
        const updates: VersionPackageUpdate[] = [];
        const changelogs: VersionPackageChangelog[] = [];
        for (const [name, current] of Object.entries(versions)) {
          const change = queued.find((q) => q.packageName === name);
          if (excluded.has(name)) {
            continue;
          }
          const graduates = graduating(name) && current.includes('-');
          if (!graduates && !change) {
            continue;
          }
          const newVersion = graduates ? (current.split('-')[0] as string) : (change?.newVersion as string);
          updates.push({
            packageName: name,
            newVersion,
            filePath: `packages/${name}/package.json`,
            action: current.includes('-') && !newVersion.includes('-') ? 'graduated' : 'bumped',
            channel: newVersion.includes('-') ? 'prerelease' : 'stable',
            group: Object.keys(groups).find((group) => groups[group]?.includes(name)),
          });
          changelogs.push({
            packageName: name,
            version: newVersion,
            previousVersion: null,
            revisionRange: 'HEAD',
            repoUrl: change?.repoUrl ?? null,
            entries: change?.entries ?? [{ type: 'added', description: `prerelease work in ${name}` }],
          });
        }
        const sync = !!opts.sync;
        return {
          dryRun: opts.dryRun,
          strategy: sync ? ('sync' as const) : ('async' as const),
          updates,
          // Sync records one shared changelog, under `monorepo` when there's no mainPackage, as the engine does.
          changelogs:
            sync && changelogs.length > 0
              ? [
                  {
                    ...(changelogs[0] as VersionPackageChangelog),
                    packageName: 'monorepo',
                    entries: changelogs.flatMap((c) => c.entries),
                  },
                ]
              : changelogs,
          tags: sync
            ? updates.slice(0, 1).map((u) => `v${u.newVersion}`)
            : updates.map((u) => `${u.packageName}@v${u.newVersion}`),
          sharedEntries: [],
        };
      };

    async function setup(opts: {
      versions: Record<string, string>;
      queued?: Queued[];
      groups?: Record<string, string[]>;
      standingPr?: Partial<typeof defaultConfig.ci.standingPr> & Record<string, unknown>;
      sync?: boolean;
      labels?: string[];
      body?: string;
      manifest?: Partial<StandingPRManifest>;
      actorPermissions?: Record<string, 'admin' | 'write'>;
      /** Who last edited the body; the bot when unset. */
      bodyEditor?: string;
      open?: boolean;
    }) {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ...defaultConfig,
        ci: { ...defaultConfig.ci, standingPr: { ...defaultConfig.ci.standingPr, ...opts.standingPr } },
        version: {
          sync: opts.sync ?? false,
          groups: Object.fromEntries(
            Object.entries(opts.groups ?? {}).map(([name, packages]) => [name, { sync: 'linked', packages }]),
          ),
        },
      } as unknown as ReturnType<typeof loadConfig>);
      workspacePackages = Object.entries(opts.versions).map(([name, version]) => workspacePackage(name, version));

      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockImplementation(
        fakeEngine(opts.versions, opts.queued, opts.groups) as unknown as typeof runVersionStep,
      );
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });

      const open = opts.open ?? opts.body !== undefined;
      const forge = await mockForge({
        standingPR: open ? openStandingPR(99, opts.labels ?? ['release']) : null,
        pullRequests: open ? { 99: { body: opts.body ?? '', labels: [] } } : {},
        comments: opts.manifest
          ? [{ id: 5, prNumber: 99, body: serializeManifest({ ...baseManifest, schemaVersion: 2, ...opts.manifest }) }]
          : [],
        actorPermissions: opts.actorPermissions,
        authoredBodies: opts.bodyEditor ? editedBy(opts.bodyEditor, opts.body ?? '') : undefined,
      });
      const writeCall = () => vi.mocked(runVersionStep).mock.calls.at(-1)?.[0] as ReleaseOptions;
      const body = () =>
        (forge.updatedPullRequests.at(-1)?.changes.body ?? forge.createdPullRequests.at(-1)?.body) as string;
      const manifest = () => {
        const writes = [...forge.createdComments, ...forge.updatedComments].map((c) => c.body);
        return parseManifest(writes.find((b) => b.includes(MANIFEST_MARKER)) as string);
      };
      return { forge, writeCall, body, manifest };
    }

    const run = (extra: { reconcile?: boolean } = {}) =>
      runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false, ...extra });

    const graduationBody = (rows: Record<string, boolean>, releaseRows: string[] = []) =>
      [
        '<!-- releasekit-selection -->',
        ...releaseRows,
        ...Object.entries(rows).map(
          ([name, ticked]) =>
            `- [${ticked ? 'x' : ' '}] \`${name}\` graduate to stable → 1.0.0 <!-- rk-grad:${name} -->`,
        ),
        '<!-- releasekit-selection-end -->',
      ].join('\n');

    it('should offer an unchanged prerelease as an unticked graduation row beside the queued changes', async () => {
      const { forge, writeCall, body, manifest } = await setup({
        versions: { a: '1.0.0', c: '2.1.0-next.3' },
        queued: [{ packageName: 'a', newVersion: '1.1.0' }],
      });

      await run();

      expect(body()).toContain('- [x] `a` → 1.1.0 <!-- rk-sel:a -->');
      expect(body()).toContain('#### Graduate to stable');
      expect(body()).toContain('- [ ] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      expect(writeCall().graduate).toBeUndefined();
      expect(manifest().versionOutput.updates.map((u) => u.packageName)).toEqual(['a']);
      expect(forge.commitStatuses.at(-1)?.state).toBe('success');
      expect(forge.createdLabels.some((l) => l.name === 'graduate:c')).toBe(true);
    });

    it('should run both dry runs on one workspace, and the write on the tree the reset brings in', async () => {
      await setup({ versions: { a: '1.0.0', c: '2.1.0-next.3' }, queued: [{ packageName: 'a', newVersion: '1.1.0' }] });
      vi.spyOn(fakeGit, 'resetHard').mockImplementation(async () => {
        workspacePackages = [...workspacePackages, workspacePackage('b')];
      });

      await run();

      const { runVersionStep } = await import('../../src/steps.js');
      const [queue, rows, write] = vi.mocked(runVersionStep).mock.calls.map(([, workspace]) => workspace);
      expect(queue?.releasable.map((p) => p.packageJson.name)).toEqual(['a', 'c']);
      expect(rows).toBe(queue);
      expect(write?.releasable.map((p) => p.packageJson.name)).toEqual(['a', 'c', 'b']);
    });

    it('should graduate a ticked row and publish its stable version from the manifest', async () => {
      const { forge, writeCall, body, manifest } = await setup({
        versions: { a: '1.0.0', c: '2.1.0-next.3' },
        queued: [{ packageName: 'a', newVersion: '1.1.0' }],
        body: graduationBody({ c: true }, ['- [x] `a` → 1.1.0 <!-- rk-sel:a -->']),
      });

      await run();

      expect(writeCall().graduate).toEqual(['c']);
      expect(body()).toContain('- [x] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      const written = manifest();
      expect(written.graduated).toEqual(['c']);
      expect(written.versionOutput.updates.find((u) => u.packageName === 'c')?.newVersion).toBe('2.1.0');

      const { runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runPublishStep).mockResolvedValue({} as Awaited<ReturnType<typeof runPublishStep>>);
      mergedVersions = { a: '1.1.0', c: '2.1.0' };
      await mockForge({
        comments: [{ id: 6, prNumber: 99, body: serializeManifest(written) }],
        pullRequests: { 99: { body: body(), labels: forge.setLabelsCalls.at(-1)?.labels ?? [] } },
      });

      await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

      const published = vi.mocked(runPublishStep).mock.calls[0]?.[0];
      expect(published?.updates.find((u) => u.packageName === 'c')?.newVersion).toBe('2.1.0');
      expect(published?.tags).toContain('c@v2.1.0');
    });

    it('should open the PR with only graduation rows after a release empties the queue, pending until one is ticked', async () => {
      fakeGit.subjects = ['chore: release 2 package(s) (#98)'];
      const { forge, body, manifest } = await setup({ versions: { c: '2.1.0-next.3', d: '0.4.0-next.1' } });

      const result = await run({ reconcile: true });

      expect(result.action).toBe('created');
      const title = 'chore: release (2 prereleases ready to graduate)';
      expect(forge.createdPullRequests[0]?.title).toBe(title);
      expect(fakeGit.committed.at(-1)).toMatchObject({ message: title, allowEmpty: true });
      expect(body()).toContain('Tick a package to graduate it to stable');
      expect(body()).toContain('- [ ] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      expect(body()).toContain('- [ ] `d` graduate to stable → 0.4.0 <!-- rk-grad:d -->');
      expect(body()).not.toContain('#### Graduate to stable');
      expect(body()).not.toContain('<!-- rk-sel:');
      expect(manifest().versionOutput.updates).toEqual([]);
      expect(forge.commitStatuses.at(-1)).toMatchObject({ state: 'pending' });
      expect(forge.commitStatuses.at(-1)?.description).toContain('tick a graduation row');
    });

    it('should clear the pending status once a graduation row is ticked with nothing else queued', async () => {
      const { forge, body } = await setup({ versions: { c: '2.1.0-next.3' }, body: graduationBody({ c: true }) });

      await run();

      expect(forge.updatedPullRequests[0]?.changes.title).toBe('chore: release 1 package(s)');
      expect(body()).toContain('- [x] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      expect(forge.commitStatuses.at(-1)?.state).toBe('success');
    });

    it('should still close the PR when nothing is queued and no package is on a prerelease line', async () => {
      const { forge } = await setup({ versions: { a: '1.0.0' }, open: true });

      const result = await run();

      expect(result.action).toBe('closed');
      expect(forge.createdPullRequests).toHaveLength(0);
    });

    it('should turn a graduation row back into a prerelease row once the package gains changes', async () => {
      const { writeCall, body } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [{ packageName: 'c', newVersion: '2.1.0-next.4' }],
        body: graduationBody({ c: true }),
      });

      await run();

      expect(writeCall().graduate).toBeUndefined();
      expect(body()).toContain(
        '- [x] `c` → 2.1.0-next.4 · `next` <!-- rk-sel:c -->\n  - [ ] graduate to stable → `2.1.0` <!-- rk-grad:c -->',
      );
    });

    it.each([
      ['a label starts a new line', '2.1.0-next.3', '2.2.0-next.0', ['release', 'bump:minor']],
      ['the PR is on the prerelease channel', '2.1.0-next.3', '2.1.0-next.4', ['release', 'channel:prerelease']],
      ['the package is still stable', '2.0.0', '2.1.0-next.0', ['release']],
    ])('should not offer or keep a graduate toggle when %s', async (_, current, newVersion, labels) => {
      const { writeCall, body } = await setup({
        versions: { c: current },
        queued: [{ packageName: 'c', newVersion }],
        labels,
        body: [
          '<!-- releasekit-selection -->',
          `- [x] \`c\` → ${newVersion} · \`next\` <!-- rk-sel:c -->`,
          '  - [x] graduate to stable → `2.1.0` <!-- rk-grad:c -->',
          '<!-- releasekit-selection-end -->',
        ].join('\n'),
      });

      await run();

      expect(writeCall().graduate).toBeUndefined();
      expect(body()).not.toContain('rk-grad:c');
    });

    it('should graduate a lockstep group through a member that is behind its line, without a hold', async () => {
      const { forge, writeCall, body } = await setup({
        versions: { a: '1.0.3', b: '1.1.0-next.3' },
        groups: { g: ['a', 'b'] },
        queued: [
          {
            packageName: 'a',
            newVersion: '1.1.0-next.4',
            entries: [{ type: 'added', description: 'add x' }],
          },
          { packageName: 'b', newVersion: '1.1.0-next.4' },
        ],
        body: [
          '<!-- releasekit-selection -->',
          '- [x] `a` → 1.1.0-next.4 · `next` <!-- rk-sel:a -->',
          '  - [x] graduate to stable → `1.1.0` <!-- rk-grad:a -->',
          '<!-- releasekit-selection-end -->',
        ].join('\n'),
      });

      await run();

      expect(writeCall().graduate).toEqual(['a', 'b']);
      expect(body()).toContain('- [x] graduate to stable → `1.1.0` <!-- rk-grad:a -->');
      expect(body()).toContain('- [x] graduate to stable → `1.1.0` <!-- rk-grad:b -->');
      expect(forge.commitStatuses.at(-1)?.description).not.toContain("can't graduate");
    });

    it("should hold the PR when a stable member's feature moves its group to stable with no graduation asked for", async () => {
      const { forge } = await setup({
        versions: { a: '1.0.3', b: '1.1.0-next.3' },
        groups: { g: ['a', 'b'] },
        queued: [
          { packageName: 'a', newVersion: '1.1.0', entries: [{ type: 'added', description: 'add x' }] },
          { packageName: 'b', newVersion: '1.1.0' },
        ],
      });

      await run();

      expect(forge.commitStatuses.at(-1)).toMatchObject({
        state: 'pending',
        description: expect.stringContaining("`a` can't graduate"),
      });
    });

    it('should graduate a changed prerelease, changes and all, through its nested toggle', async () => {
      const { forge, writeCall } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [{ packageName: 'c', newVersion: '2.1.0-next.4' }],
        body: [
          '<!-- releasekit-selection -->',
          '- [x] `c` → 2.1.0-next.4 · `next` <!-- rk-sel:c -->',
          '  - [x] graduate to stable → `2.1.0` <!-- rk-grad:c -->',
          '<!-- releasekit-selection-end -->',
        ].join('\n'),
      });

      await run();

      expect(writeCall().graduate).toEqual(['c']);
      expect(forge.commitStatuses.at(-1)?.state).toBe('success');
    });

    it('should count a hand-typed [X] on a channel toggle or graduation row as ticked', async () => {
      const { writeCall } = await setup({
        versions: { a: '1.0.0', c: '2.1.0-next.3' },
        queued: [{ packageName: 'a', newVersion: '1.1.0' }],
        standingPr: { channelToggle: true },
        body: [
          '<!-- releasekit-selection -->',
          '- [x] `a` → 1.1.0 <!-- rk-sel:a -->',
          '  - [X] ship as prerelease → `1.1.0-next.0` · `next` <!-- rk-pre:a -->',
          '- [X] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->',
          '<!-- releasekit-selection-end -->',
        ].join('\n'),
      });

      await run();

      expect(writeCall().prereleaseScope).toEqual(['a']);
      expect(writeCall().graduate).toEqual(['c']);
    });

    it('should graduate a changed prerelease through a graduate:<package> label', async () => {
      const { writeCall, manifest } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [{ packageName: 'c', newVersion: '2.1.0-next.4' }],
        labels: ['release', 'graduate:c'],
        open: true,
      });

      await run();

      expect(writeCall().graduate).toEqual(['c']);
      expect(manifest().versionOutput.updates).toMatchObject([{ packageName: 'c', newVersion: '2.1.0' }]);
    });

    it('should hold the status, naming the package, when its queued changes need more than the line’s bump', async () => {
      const { forge } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [
          {
            packageName: 'c',
            newVersion: '2.1.0-next.4',
            entries: [{ type: 'changed', description: 'drop the old API', breaking: true }],
          },
        ],
        labels: ['release', 'graduate:c'],
        open: true,
      });

      await run();

      const status = forge.commitStatuses.at(-1);
      expect(status?.state).toBe('pending');
      expect(status?.description).toContain("`c` can't graduate");
      expect(status?.description).toContain('`bump:major` + `channel:prerelease`');
    });

    it('should let a graduate:<package> label tick the row, and drop the tick once the label goes', async () => {
      const ticked = await setup({ versions: { c: '2.1.0-next.3' }, labels: ['release', 'graduate:c'], open: true });

      await run();

      expect(ticked.writeCall().graduate).toEqual(['c']);
      const labelledBody = ticked.body();
      expect(labelledBody).toContain('- [x] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');

      const removed = await setup({
        versions: { c: '2.1.0-next.3' },
        labels: ['release'],
        body: labelledBody,
        manifest: { overrideLabels: ['graduate:c'], graduated: ['c'] },
      });

      await run();

      expect(removed.writeCall().graduate).toBeUndefined();
      expect(removed.body()).toContain('- [ ] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
    });

    it('should graduate linked group members together from one ticked row', async () => {
      const { writeCall, body } = await setup({
        versions: { c: '2.1.0-next.3', d: '2.1.0-next.3' },
        groups: { family: ['c', 'd'] },
        body: graduationBody({ c: true, d: false }),
      });

      await run();

      expect(writeCall().graduate).toEqual(['c', 'd']);
      expect(body()).toContain('- [x] `d` graduate to stable → 2.1.0 <!-- rk-grad:d -->');
    });

    it("should ungraduate a linked group when any member's row is unticked", async () => {
      const { writeCall, body } = await setup({
        versions: { c: '2.1.0-next.3', d: '2.1.0-next.3' },
        groups: { family: ['c', 'd'] },
        body: graduationBody({ c: false, d: true }),
        manifest: { graduated: ['c', 'd'], graduationRows: ['c', 'd'] },
      });

      await run();

      expect(writeCall().graduate).toBeUndefined();
      expect(body()).toContain('- [ ] `d` graduate to stable → 2.1.0 <!-- rk-grad:d -->');
    });

    it('should not offer a linked member its own row while a group-mate has queued changes', async () => {
      const { body } = await setup({
        versions: { c: '2.1.0-next.3', d: '2.1.0-next.3' },
        groups: { family: ['c', 'd'] },
        queued: [{ packageName: 'c', newVersion: '2.1.0-next.4' }],
      });

      await run();

      expect(body()).not.toContain('<!-- rk-grad:d -->');
    });

    it('should keep the approved graduation when an unauthorized actor unticks it', async () => {
      const { writeCall, body, manifest } = await setup({
        versions: { c: '2.1.0-next.3' },
        standingPr: { authorization: { requiredPermission: 'admin' } },
        body: graduationBody({ c: false }),
        bodyEditor: 'rando',
        manifest: { graduated: ['c'] },
      });

      await run();

      expect(writeCall().graduate).toEqual(['c']);
      expect(body()).toContain('- [x] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      expect(manifest().graduationRows).toEqual(['c']);
    });

    it('should not carry an approved graduation row over to changes that arrive later', async () => {
      const { writeCall } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [{ packageName: 'c', newVersion: '2.1.0-next.4' }],
        standingPr: { authorization: { requiredPermission: 'admin' }, channelToggle: true },
        body: graduationBody({ c: true }),
        manifest: { graduated: ['c'], graduationRows: ['c'] },
      });

      await run();

      expect(writeCall().graduate).toBeUndefined();
    });

    it('should revert an unauthorized graduation tick and post a notice', async () => {
      const { forge, writeCall, body } = await setup({
        versions: { c: '2.1.0-next.3' },
        standingPr: { authorization: { requiredPermission: 'admin' } },
        body: graduationBody({ c: true }),
        bodyEditor: 'rando',
        manifest: {},
        actorPermissions: { rando: 'write' },
      });

      await run();

      expect(writeCall().graduate).toBeUndefined();
      expect(body()).toContain('- [ ] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
      expect(forge.upsertedComments.some((c) => c.marker === '<!-- releasekit-channel-denied -->')).toBe(true);
    });

    it('should give the feeder previews’ snapshot the status’s reason for a PR with nothing ticked', async () => {
      const { forge: updateForge, manifest } = await setup({ versions: { c: '2.1.0-next.3' } });
      await run();

      const forge = await mockForge({
        standingPR: openStandingPR(42),
        comments: [{ id: 6, prNumber: 42, body: serializeManifest(manifest()) }],
      });
      const snapshot = await fetchStandingPRSnapshot(forge, defaultConfig.ci as unknown as CIConfig);

      expect(snapshot).toMatchObject({
        gateState: 'pending',
        gateReason: 'Nothing to release: tick a graduation row to ship its stable version',
      });
      expect(updateForge.commitStatuses.at(-1)?.description).toBe(snapshot?.gateReason);
    });

    it('should start the minAge wait when changes arrive, not when the graduation-only PR opened', async () => {
      const { forge } = await setup({
        versions: { a: '1.0.0', c: '2.1.0-next.3' },
        queued: [{ packageName: 'a', newVersion: '1.1.0' }],
        standingPr: { minAge: '1d' },
        open: true,
        manifest: {
          firstUpdatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
          versionOutput: { ...baseManifest.versionOutput, updates: [] },
        },
      });

      await run();

      expect(forge.commitStatuses.at(-1)).toMatchObject({
        state: 'pending',
        description: expect.stringMatching(/Waiting .+ for minAge/),
      });
    });

    it('should report a graduation hold as pending in the feeder previews’ snapshot', async () => {
      const { manifest } = await setup({
        versions: { c: '2.1.0-next.3' },
        queued: [
          {
            packageName: 'c',
            newVersion: '2.1.0-next.4',
            entries: [{ type: 'changed', description: 'drop the old API', breaking: true }],
          },
        ],
        labels: ['release', 'graduate:c'],
        open: true,
      });
      await run();

      const forge = await mockForge({
        standingPR: openStandingPR(42),
        comments: [{ id: 6, prNumber: 42, body: serializeManifest(manifest()) }],
      });
      const snapshot = await fetchStandingPRSnapshot(forge, defaultConfig.ci as unknown as CIConfig);

      expect(snapshot).toMatchObject({
        gateState: 'pending',
        gateReason: expect.stringContaining("`c` can't graduate"),
      });
    });

    it('should offer graduation rows below minPackages, holding the queued changes back', async () => {
      const { writeCall, body } = await setup({
        versions: { a: '1.0.0', c: '2.1.0-next.3' },
        queued: [{ packageName: 'a', newVersion: '1.1.0' }],
        standingPr: { minPackages: 2 },
      });

      const result = await run();

      expect(result.action).toBe('created');
      expect(writeCall().exclude).toEqual(['a']);
      expect(body()).not.toContain('<!-- rk-sel:a -->');
      expect(body()).toContain('- [ ] `c` graduate to stable → 2.1.0 <!-- rk-grad:c -->');
    });

    describe('sync releases', () => {
      const syncVersions = { a: '1.1.0-next.3', b: '1.1.0-next.3' };
      const queuedSync = [
        { packageName: 'a', newVersion: '1.1.0-next.4' },
        { packageName: 'b', newVersion: '1.1.0-next.4' },
      ];

      it('should open the PR with only the graduation checkbox when nothing is queued', async () => {
        const { forge, writeCall, body } = await setup({ versions: syncVersions, sync: true });

        const result = await run({ reconcile: true });

        expect(result.action).toBe('created');
        expect(writeCall().stable).toBeUndefined();
        expect(forge.createdPullRequests[0]?.title).toBe('chore: release (v1.1.0 ready to graduate)');
        expect(body()).toContain('- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
        expect(body()).not.toContain('Merging this PR will publish');
        expect(forge.commitStatuses.at(-1)?.state).toBe('pending');
      });

      it('should graduate everything once the checkbox is ticked', async () => {
        const { forge, writeCall, body, manifest } = await setup({
          versions: syncVersions,
          sync: true,
          body: '- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
        });

        await run();

        expect(writeCall().stable).toBe(true);
        expect(body()).toContain('Merging this PR will publish **v1.1.0**');
        expect(body()).toContain('- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
        expect(manifest().graduated).toEqual(['a', 'b']);
        expect(manifest().graduationRows).toEqual(['a', 'b']);
        expect(forge.commitStatuses.at(-1)?.state).toBe('success');
      });

      it('should drop a tick given with nothing queued once changes are queued', async () => {
        const { writeCall, body } = await setup({
          versions: syncVersions,
          sync: true,
          queued: queuedSync,
          standingPr: { channelToggle: true },
          body: '- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
          manifest: { graduated: ['a', 'b'], graduationRows: ['a', 'b'] },
        });

        await run();

        expect(writeCall().stable).toBeUndefined();
        expect(body()).toContain('- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
      });

      it('should offer the checkbox under queued changes, unticked', async () => {
        const { body } = await setup({ versions: syncVersions, sync: true, queued: queuedSync });

        await run();

        expect(body()).toContain('Merging this PR will publish **v1.1.0-next.4**');
        expect(body()).toContain('- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
      });

      it('should graduate queued changes instead of publishing the next prerelease once the checkbox is ticked', async () => {
        const { writeCall, body } = await setup({
          versions: syncVersions,
          sync: true,
          queued: queuedSync,
          body: '- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
        });

        await run();

        expect(writeCall().stable).toBe(true);
        expect(body()).toContain('Merging this PR will publish **v1.1.0**');
        expect(body()).toContain('- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
      });

      it.each([
        ['mention the graduation in a truncated changelog once it is ticked', 'x', true],
        ['not mention a graduation that is only offered', ' ', false],
      ])('should %s', async (_, tick, blamed) => {
        // Refs render as links, so the body goes over its limit while the manifest stays under its own.
        const entries = Array.from({ length: 400 }, (_, i) => ({
          type: 'added',
          description: `add ${i}`,
          issueIds: ['#1', '#2', '#3', '#4', '#5'],
        }));
        const { body } = await setup({
          versions: syncVersions,
          sync: true,
          queued: [{ packageName: 'a', newVersion: '1.1.0-next.4', entries, repoUrl: 'https://github.com/owner/repo' }],
          standingPr: { channelToggle: true },
          body: `- [${tick}] graduate to stable → v1.1.0 <!-- rk-grad-sync -->`,
        });

        await run();

        expect(body()).toContain('Changelog truncated');
        expect(body()).toContain('so the changelog spans the entire git history. Add one to scope it.');
        expect(body().includes('A graduating package')).toBe(blamed);
      });

      it('should hold the status when the queued changes need more than the line’s bump', async () => {
        const { forge } = await setup({
          versions: syncVersions,
          sync: true,
          queued: [
            {
              packageName: 'a',
              newVersion: '1.1.0-next.4',
              entries: [{ type: 'changed', description: 'drop the old API', breaking: true }],
            },
            { packageName: 'b', newVersion: '1.1.0-next.4' },
          ],
          standingPr: { channelToggle: true },
          body: '- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
        });

        await run();

        const status = forge.commitStatuses.at(-1);
        expect(status?.state).toBe('pending');
        expect(status?.description).toContain("The release can't graduate: its queued changes need a major bump");
      });

      it('should close instead of offering the checkbox when only a package the release skips is a prerelease', async () => {
        const { body } = await setup({ versions: { a: '1.2.0', b: '1.2.0' }, sync: true, open: true });
        workspacePackages = Object.entries({ a: '1.2.0', b: '1.2.0', skipped: '0.1.0-dev.0' }).map(([name, version]) =>
          workspacePackage(name, version),
        );

        const result = await run();

        expect(result.action).toBe('closed');
        expect(body()).toBeUndefined();
      });

      it.each([
        ['a hand-typed [X]', '- [X] graduate to stable → v1.1.0 <!-- rk-grad-sync -->', true],
        [
          'only the checkbox row, not a copy behind a quote',
          '> - [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->\n- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
          undefined,
        ],
      ])('should read %s', async (_label, body, stable) => {
        const { writeCall } = await setup({ versions: syncVersions, sync: true, body });

        await run();

        expect(writeCall().stable).toBe(stable);
      });

      describe('before any tag exists', () => {
        async function firstRelease(opts: Parameters<typeof setup>[0]) {
          const result = await setup(opts);
          const { runVersionStep } = await import('../../src/steps.js');
          const engine = vi.mocked(runVersionStep).getMockImplementation() as typeof runVersionStep;
          vi.mocked(runVersionStep).mockImplementation(async (o) => {
            const output = await engine(o);
            return { ...output, updates: output.updates.map((u) => ({ ...u, action: 'first-release' as const })) };
          });
          return result;
        }

        it('should offer the checkbox for a first release staged at a prerelease', async () => {
          const { body } = await firstRelease({ versions: syncVersions, sync: true });

          const result = await run({ reconcile: true });

          expect(result.action).toBe('created');
          expect(body()).toContain('- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
        });

        it('should keep an approved tick when an unauthorized actor unticks it', async () => {
          const ticked = await firstRelease({
            versions: syncVersions,
            sync: true,
            body: '- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
          });
          await run();
          const approved = ticked.manifest();
          expect(approved.graduated).toEqual(['a', 'b']);

          const later = await firstRelease({
            versions: syncVersions,
            sync: true,
            standingPr: { authorization: { requiredPermission: 'admin' } },
            body: '- [ ] graduate to stable → v1.1.0 <!-- rk-grad-sync -->',
            bodyEditor: 'rando',
            manifest: { graduated: approved.graduated, graduationRows: approved.graduationRows },
          });
          await run();

          expect(later.writeCall().stable).toBe(true);
          expect(later.body()).toContain('- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
        });
      });

      it('should tick the checkbox from release:graduate', async () => {
        const { writeCall, body } = await setup({
          versions: syncVersions,
          sync: true,
          labels: ['release', 'release:graduate'],
          open: true,
        });

        await run();

        expect(writeCall().stable).toBe(true);
        expect(body()).toContain('- [x] graduate to stable → v1.1.0 <!-- rk-grad-sync -->');
      });
    });
  });

  describe('preview-notes editable region', () => {
    async function setupPreviewPR(opts: {
      labels: string[];
      liveBody?: string;
      freshNotes?: Record<string, string>;
      packages?: string[];
    }) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = withPackageChangelogs(
        createMockVersionOutput(
          (opts.packages ?? ['@scope/core']).map((packageName) => ({ packageName, newVersion: '1.2.3' })),
        ),
      );
      vi.mocked(runVersionStep)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>)
        .mockResolvedValueOnce(versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({
        packageNotes: {},
        releaseNotes: opts.freshNotes ?? {},
        files: [],
      });

      const forge = await mockForge({
        standingPR: openStandingPR(99, opts.labels),
        pullRequests: { 99: { body: opts.liveBody ?? '', labels: [] } },
      });

      return { forge, runNotesStepMock: vi.mocked(runNotesStep) };
    }

    it('should seed generated notes into the editable region when the preview label is present', async () => {
      const { forge, runNotesStepMock } = await setupPreviewPR({
        labels: ['release', 'release:preview-notes'],
        liveBody: '',
        freshNotes: { '@scope/core': 'Generated notes for core' },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(runNotesStepMock.mock.calls.at(-1)?.[1]).toMatchObject({ skipReleaseNotes: false });
      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('## Release Notes');
      expect(body).toContain('<!-- releasekit-notes:@scope/core -->');
      expect(body).toContain('Generated notes for core');
    });

    it('should preserve a human-edited region across an update without regenerating', async () => {
      const editedBody = renderNotesRegion({ '@scope/core': 'HUMAN EDITED notes' });
      const { forge, runNotesStepMock } = await setupPreviewPR({
        labels: ['release', 'release:preview-notes'],
        liveBody: editedBody,
        // The edit must win even if fresh notes were returned.
        freshNotes: { '@scope/core': 'REGENERATED notes' },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      // Every releasing package already has a region → LLM generation is skipped.
      expect(runNotesStepMock.mock.calls.at(-1)?.[1]).toMatchObject({ skipReleaseNotes: true });
      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('HUMAN EDITED notes');
      expect(body).not.toContain('REGENERATED notes');
    });

    it('should normalise a human edit’s CRLF line endings to LF', async () => {
      const editedBody = renderNotesRegion({ '@scope/core': 'HUMAN line one\n\nline two' }).replaceAll('\n', '\r\n');
      const { forge } = await setupPreviewPR({
        labels: ['release', 'release:preview-notes'],
        liveBody: editedBody,
        freshNotes: { '@scope/core': 'REGENERATED notes' },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('HUMAN line one\n\nline two');
      expect(body).not.toContain('\r');
    });

    it('should keep a human edit pasted onto the marker lines', async () => {
      const editedBody = renderNotesRegion({ '@scope/core': 'x' }).replace(
        /-->\n\nx\n\n<!--/,
        '-->HUMAN line one\nline two<!--',
      );
      const { forge } = await setupPreviewPR({
        labels: ['release', 'release:preview-notes'],
        liveBody: editedBody,
        freshNotes: { '@scope/core': 'REGENERATED notes' },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('HUMAN line one\nline two');
      expect(body).not.toContain('REGENERATED notes');
    });

    it('should preserve a sync monorepo notes region across an update', async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      const versionOutput = {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        strategy: 'sync' as const,
        tags: ['v1.2.3'],
        changelogs: [
          {
            packageName: 'monorepo',
            version: '1.2.3',
            previousVersion: '1.2.2',
            revisionRange: 'v1.2.2..v1.2.3',
            repoUrl: null,
            entries: [],
          },
        ],
      };
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({
        packageNotes: {},
        releaseNotes: { monorepo: 'REGENERATED notes' },
        files: [],
      });
      const forge = await mockForge({
        standingPR: openStandingPR(99, ['release', 'release:preview-notes']),
        pullRequests: { 99: { body: renderNotesRegion({ monorepo: 'HUMAN SYNC NOTES' }), labels: [] } },
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(vi.mocked(runNotesStep).mock.calls.at(-1)?.[1]).toMatchObject({ skipReleaseNotes: true });
      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('HUMAN SYNC NOTES');
      expect(body).not.toContain('REGENERATED notes');
    });

    it('should regenerate a region whose end marker was deleted rather than swallow the rest of the body', async () => {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue(
        twoPackageOutput() as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runNotesStep).mockResolvedValue({
        packageNotes: {},
        releaseNotes: { '@scope/a': 'FRESH A', '@scope/b': 'FRESH B' },
        files: [],
      });
      const forge = await mockForge({
        standingPR: openStandingPR(99, ['release', 'release:preview-notes']),
        pullRequests: { 99: { body: bodyMissingEndMarker(), labels: [] } },
      });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(logged.mock.calls.map(([line]) => String(line))).toContainEqual(
        expect.stringContaining('`@scope/a` is missing its end marker'),
      );
      expect(vi.mocked(runNotesStep).mock.calls.at(-1)?.[1]).toMatchObject({ skipReleaseNotes: false });
      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).toContain('<!-- releasekit-notes:@scope/a -->\n\nFRESH A\n\n<!-- releasekit-notes-end:@scope/a -->');
      expect(body).toContain('<!-- releasekit-notes:@scope/b -->\n\nEDIT B\n\n<!-- releasekit-notes-end:@scope/b -->');
      expect(body.split(MERGE_HINT)).toHaveLength(2);
      expect(body).not.toContain('&lt;!-- releasekit-notes');
    });

    it('should not add a notes region when the preview label is absent', async () => {
      const { forge } = await setupPreviewPR({ labels: ['release'], freshNotes: {} });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body).not.toContain('## Release Notes');
      expect(body).not.toContain('<!-- releasekit-notes');
    });

    it('should shed the notes region rather than emit an over-cap body when notes are inflated', async () => {
      // An over-limit body would 422 and wedge every future update.
      const bigNote = Array.from({ length: 300 }, (_, i) => `- inflated note line ${i}`).join('\n');
      const freshNotes = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`@scope/pkg${i}`, bigNote]));
      const { forge } = await setupPreviewPR({
        labels: ['release', 'release:preview-notes'],
        freshNotes,
        packages: Object.keys(freshNotes),
      });

      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });

      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      expect(body.length).toBeLessThanOrEqual(STANDING_PR_BODY_CAP);
      expect(body).toContain('Release notes omitted');
      expect(body).not.toContain('<!-- releasekit-notes:@scope/pkg0 -->');
      const bodies = forge.updatedPullRequests
        .map((u) => u.changes.body)
        .filter((b): b is string => typeof b === 'string');
      for (const b of bodies) {
        expect(b.length).toBeLessThanOrEqual(STANDING_PR_BODY_CAP);
      }
    });
  });

  describe('preview-notes refresh', () => {
    const notesLabels = ['release', 'release:preview-notes'];
    /** The keys of each release-notes generation, the stand-in for an LLM call. */
    let generatedFor: string[][];

    function output(entriesByPackage: Record<string, string[]>) {
      return {
        ...createMockVersionOutput(
          Object.keys(entriesByPackage).map((packageName) => ({ packageName, newVersion: '1.1.0' })),
        ),
        changelogs: Object.entries(entriesByPackage).map(([packageName, descriptions]) => ({
          packageName,
          version: '1.1.0',
          previousVersion: '1.0.0',
          revisionRange: 'HEAD',
          repoUrl: null,
          entries: descriptions.map((description) => ({ type: 'fix', description })),
        })),
      };
    }

    type Output = ReturnType<typeof output>;
    type Changelog = Output['changelogs'][number];

    const describeEntries = (cl: Changelog) =>
      `Notes for ${cl.packageName}: ${cl.entries.map((e) => e.description).join(', ')}`;

    async function stubSteps(versionOutput: Output, notesFor: (cl: Changelog) => string = describeEntries) {
      const { runVersionStep, runNotesStep, runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue(
        versionOutput as unknown as Awaited<ReturnType<typeof runVersionStep>>,
      );
      vi.mocked(runPublishStep).mockResolvedValue({
        git: { committed: true, tags: [], pushed: true },
      } as unknown as Awaited<ReturnType<typeof runPublishStep>>);
      generatedFor = [];
      vi.mocked(runNotesStep).mockImplementation(async (vo, opts) => {
        const changelogs = (vo.changelogs as Changelog[]).filter(
          (cl) => !opts.releaseNotesFor || opts.releaseNotesFor.includes(cl.packageName),
        );
        if (opts.skipReleaseNotes) {
          return { packageNotes: {}, files: [] };
        }
        generatedFor.push(changelogs.map((cl) => cl.packageName));
        return {
          packageNotes: {},
          releaseNotes: Object.fromEntries(changelogs.map((cl) => [cl.packageName, notesFor(cl)])),
          files: [],
        };
      });
    }

    interface PrState {
      body: string;
      manifest: string;
    }

    /** Runs an update against the body and manifest a previous update left, as the next real run would see them. */
    async function update(versionOutput: Output, prior?: PrState, notesFor?: (cl: Changelog) => string) {
      await stubSteps(versionOutput, notesFor);
      const forge = await mockForge({
        standingPR: openStandingPR(99, notesLabels),
        pullRequests: { 99: { body: prior?.body ?? '', labels: notesLabels } },
        comments: prior ? [{ id: 1, body: prior.manifest }] : [],
      });
      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });
      const body = forge.updatedPullRequests.at(-1)?.changes.body as string;
      const manifest = forge.upsertedComments.findLast((c) => c.marker === MANIFEST_MARKER)?.body as string;
      return { body, manifest, regions: extractNotesRegions(body, versionOutput) };
    }

    async function publish(versionOutput: Output, pr: PrState, notesFor?: (cl: Changelog) => string) {
      await stubSteps(versionOutput, notesFor);
      mergedVersions = Object.fromEntries(versionOutput.updates.map((u) => [u.packageName, u.newVersion]));
      await mockForge({
        comments: [{ id: 1, body: pr.manifest }],
        pullRequests: { 99: { body: pr.body, labels: [] } },
      });
      await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });
      const { runPublishStep } = await import('../../src/steps.js');
      return vi.mocked(runPublishStep).mock.calls.at(-1)?.[2];
    }

    function notesSection(body: string): string {
      return body.slice(body.indexOf('## Release Notes'), body.lastIndexOf('<!-- releasekit-notes-end:'));
    }

    function editRegion(body: string, from: string, to: string): string {
      expect(body).toContain(from);
      return body.replace(from, to);
    }

    function withoutNotesState(manifest: string): string {
      const { notesRegions: _, ...rest } = parseManifest(manifest);
      return serializeManifest(rest);
    }

    const failingLlm = (): string => {
      throw new Error('llm.model is not set');
    };

    const initial = { 'pkg-a': ['fix a'], 'pkg-b': ['fix b'] };
    const newCommitForB = { 'pkg-a': ['fix a'], 'pkg-b': ['fix b', 'fix b again'] };
    const newCommits = { 'pkg-a': ['fix a', 'fix a again'], 'pkg-b': ['fix b', 'fix b again'] };

    it('should record state for each key it seeds', async () => {
      const seeded = await update(output(initial));

      expect(generatedFor).toEqual([['pkg-a', 'pkg-b']]);
      const state = parseManifest(seeded.manifest).notesRegions;
      expect(Object.keys(state ?? {})).toEqual(['pkg-a', 'pkg-b']);
      expect(state?.['pkg-a']).toEqual({ inputHash: expect.any(String), renderedHash: expect.any(String) });
    });

    it('should regenerate every unedited region when shared-package entries change, and none for repo-level ones', async () => {
      const withShared = (sharedEntries: { type: string; description: string; sharedPackage?: boolean }[]) =>
        ({ ...output(initial), sharedEntries }) as Output;
      const seeded = await update(output(initial));

      const repoLevel = await update(withShared([{ type: 'ci', description: 'pin the runner' }]), seeded);
      expect(generatedFor).toEqual([]);

      await update(withShared([{ type: 'fix', description: 'fix the core', sharedPackage: true }]), repoLevel);
      expect(generatedFor).toEqual([['pkg-a', 'pkg-b']]);
    });

    it("should regenerate a primary's unedited region when its bundled releases change", async () => {
      const withBundled = (description: string) =>
        ({
          ...output(initial),
          changelogs: output(initial).changelogs.map((c) =>
            c.packageName === 'pkg-a' ? { ...c, bundled: [{ packageName: 'lib', versions: ['1.0.1'] }] } : c,
          ),
          bundledReleases: [{ packageName: 'lib', version: '1.0.1', entries: [{ type: 'fix', description }] }],
        }) as Output;
      const seeded = await update(withBundled('fix lib'));

      await update(withBundled('fix lib differently'), seeded);

      expect(generatedFor).toEqual([['pkg-a']]);
    });

    it("should regenerate only the changed package's unedited region", async () => {
      const seeded = await update(output(initial));

      const next = await update(output(newCommitForB), seeded);

      expect(generatedFor).toEqual([['pkg-b']]);
      expect(next.regions).toEqual({
        'pkg-a': 'Notes for pkg-a: fix a',
        'pkg-b': 'Notes for pkg-b: fix b, fix b again',
      });
    });

    it('should make no LLM call and leave the regions byte-identical when nothing changed', async () => {
      const seeded = await update(output(initial));

      const next = await update(output(initial), seeded);

      expect(generatedFor).toEqual([]);
      expect(notesSection(next.body)).toBe(notesSection(seeded.body));
      expect(parseManifest(next.manifest).notesRegions).toEqual(parseManifest(seeded.manifest).notesRegions);
    });

    it('should keep an edited region when its inputs change', async () => {
      const seeded = await update(output(initial));
      const body = editRegion(seeded.body, 'Notes for pkg-a: fix a', 'HAND-WRITTEN A');

      const next = await update(output(newCommits), { ...seeded, body });

      expect(generatedFor).toEqual([['pkg-b']]);
      expect(next.regions).toEqual({ 'pkg-a': 'HAND-WRITTEN A', 'pkg-b': 'Notes for pkg-b: fix b, fix b again' });
      expect(Object.keys(parseManifest(next.manifest).notesRegions ?? {})).toEqual(['pkg-b']);
    });

    it('should treat a region the web editor saved with CRLF line endings as unedited', async () => {
      const seeded = await update(output(initial), undefined, (cl) => `Notes for ${cl.packageName}\n\n- line`);
      const body = seeded.body.replace(/\n/g, '\r\n');

      await update(output(newCommits), { ...seeded, body });

      expect(generatedFor).toEqual([['pkg-a', 'pkg-b']]);
    });

    it('should re-seed a cleared region', async () => {
      const seeded = await update(output(initial));
      const body = editRegion(seeded.body, 'Notes for pkg-a: fix a', '');

      const next = await update(output(initial), { ...seeded, body });

      expect(generatedFor).toEqual([['pkg-a']]);
      expect(next.regions).toEqual(seeded.regions);
    });

    it('should keep the current regions and their state when regeneration fails', async () => {
      const seeded = await update(output(initial));

      const next = await update(output(newCommits), seeded, failingLlm);

      expect(notesSection(next.body)).toBe(notesSection(seeded.body));
      expect(parseManifest(next.manifest).notesRegions).toEqual(parseManifest(seeded.manifest).notesRegions);
    });

    it('should leave every region as it is under a manifest without notes state', async () => {
      const seeded = await update(output(initial));

      const next = await update(output(newCommits), { ...seeded, manifest: withoutNotesState(seeded.manifest) });

      expect(generatedFor).toEqual([]);
      expect(next.regions).toEqual(seeded.regions);
    });

    it('should regenerate unedited regions when the release-notes config changes', async () => {
      const seeded = await update(output(initial));
      const { loadConfig } = await import('@releasekit/config');
      const config = loadConfig({ cwd: '/test' });
      vi.mocked(loadConfig).mockReturnValue({
        ...config,
        notes: { releaseNotes: { llm: { provider: 'openai', model: 'other-model', tasks: { releaseNotes: true } } } },
      } as ReturnType<typeof loadConfig>);

      await update(output(initial), seeded);

      expect(generatedFor).toEqual([['pkg-a', 'pkg-b']]);
    });

    it('should write a credited author into the body without a live mention, and still regenerate the region when its inputs change', async () => {
      const credited = (cl: Changelog) => `- Fix, thank you @alice (${cl.packageName})`;
      const seeded = await update(output(initial), undefined, credited);

      expect(seeded.body).toContain('thank you \\@alice');
      expect(seeded.body).not.toMatch(/(?<!\\)@alice/);

      await update(output(newCommitForB), seeded, credited);

      expect(generatedFor).toEqual([['pkg-b']]);
      expect(await publish(output(initial), seeded, credited)).toMatchObject({
        'pkg-a': '- Fix, thank you \\@alice (pkg-a)',
      });
    });

    describe('at publish', () => {
      it('should ship an unedited region as written, with no LLM call for its key', async () => {
        const seeded = await update(output(initial));

        const notes = await publish(output(initial), seeded, () => 'REGENERATED');

        expect(generatedFor).toEqual([]);
        expect(notes).toEqual(seeded.regions);
      });

      it('should regenerate an unedited region that was truncated', async () => {
        const long = (cl: Changelog) =>
          cl.packageName === 'pkg-a' ? `- ${'long line\n- '.repeat(1000)}end` : describeEntries(cl);
        const seeded = await update(output(initial), undefined, long);
        expect(seeded.regions['pkg-a']).toContain('…(truncated)');

        const notes = await publish(output(initial), seeded, long);

        expect(generatedFor).toEqual([['pkg-a']]);
        expect(notes?.['pkg-a']).toMatch(/end$/);
        expect(notes?.['pkg-b']).toBe('Notes for pkg-b: fix b');
      });

      it('should ship an edited region as written', async () => {
        const seeded = await update(output(initial));
        const body = editRegion(seeded.body, 'Notes for pkg-a: fix a', 'HAND-WRITTEN A');

        const notes = await publish(output(initial), { ...seeded, body }, () => 'REGENERATED');

        expect(generatedFor).toEqual([]);
        expect(notes).toEqual({ 'pkg-a': 'HAND-WRITTEN A', 'pkg-b': 'Notes for pkg-b: fix b' });
      });

      it('should ship every region as written under a manifest without notes state', async () => {
        const long = (cl: Changelog) => `- ${'long line\n- '.repeat(1000)}${cl.packageName}`;
        const seeded = await update(output(initial), undefined, long);

        const notes = await publish(output(initial), { ...seeded, manifest: withoutNotesState(seeded.manifest) }, long);

        expect(generatedFor).toEqual([]);
        expect(notes).toEqual(seeded.regions);
      });

      it('should ship a truncated region when its regeneration fails', async () => {
        const long = (cl: Changelog) => `- ${'long line\n- '.repeat(1000)}${cl.packageName}`;
        const seeded = await update(output(initial), undefined, long);

        const notes = await publish(output(initial), seeded, failingLlm);

        expect(notes).toEqual(seeded.regions);
      });

      it('should leave the merged release commit to the publish step without writing a notes file', async () => {
        const seeded = await update(output(initial));
        const commitsBeforePublish = fakeGit.committed.length;
        const { writeFileSync } = await import('node:fs');

        await publish(output(initial), seeded);

        expect(parseManifest(seeded.manifest).notesFiles).toEqual([]);
        expect(vi.mocked(writeFileSync)).not.toHaveBeenCalled();
        expect(fakeGit.committed).toHaveLength(commitsBeforePublish);
        expect(fakeGit.tagged).toEqual([]);
      });

      it('should ship a region the web editor saved with CRLF line endings with LF ones', async () => {
        const seeded = await update(output(initial), undefined, (cl) => `Notes for ${cl.packageName}\n\n- line`);

        const notes = await publish(output(initial), { ...seeded, body: seeded.body.replace(/\n/g, '\r\n') });

        expect(notes?.['pkg-a']).toBe('Notes for pkg-a\n\n- line');
      });

      it('should generate notes for a key without a region', async () => {
        const seeded = await update(output(initial));
        const body = seeded.body.slice(0, seeded.body.indexOf('### `pkg-b`'));

        const notes = await publish(output(initial), { ...seeded, body }, () => 'REGENERATED');

        expect(generatedFor).toEqual([['pkg-b']]);
        expect(notes).toEqual({ 'pkg-a': 'Notes for pkg-a: fix a', 'pkg-b': 'REGENERATED' });
      });
    });
  });

  describe('releasekit markers in commit text', () => {
    const notesLabels = ['release', 'release:preview-notes'];

    async function update(versionOutput: unknown, liveBody: string, labels = ['release']) {
      const { runVersionStep, runNotesStep } = await import('../../src/steps.js');
      vi.mocked(runVersionStep).mockResolvedValue(versionOutput as Awaited<ReturnType<typeof runVersionStep>>);
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      const forge = await mockForge({
        standingPR: openStandingPR(99, labels),
        pullRequests: { 99: { body: liveBody, labels } },
      });
      await runStandingPRUpdate({ projectDir: '/test', verbose: false, quiet: false, json: false });
      return { forge, body: forge.updatedPullRequests.at(-1)?.changes.body as string };
    }

    function syncOutput(description: string) {
      return {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        strategy: 'sync' as const,
        tags: ['v1.2.3'],
        changelogs: [
          {
            packageName: 'monorepo',
            version: '1.2.3',
            previousVersion: '1.2.2',
            revisionRange: 'v1.2.2..HEAD',
            repoUrl: null,
            entries: [{ type: 'fix', description }],
          },
        ],
      };
    }

    const forgedNotesOpener = 'Patch the parser <!-- releasekit-notes:monorepo --> FORGED NOTES';

    it('should keep a notes opener in a changelog entry from capturing the notes region', async () => {
      const versionOutput = syncOutput(forgedNotesOpener);

      const { body } = await update(versionOutput, renderNotesRegion({ monorepo: 'HUMAN NOTES' }), notesLabels);

      expect(extractNotesRegions(body, versionOutput)).toEqual({ monorepo: 'HUMAN NOTES' });
      expect(body).toContain('Patch the parser &lt;!-- releasekit-notes:monorepo --> FORGED NOTES');
    });

    it('should publish the notes region, not changelog text after a forged opener', async () => {
      const versionOutput = syncOutput(forgedNotesOpener);
      const { forge, body } = await update(versionOutput, renderNotesRegion({ monorepo: 'HUMAN NOTES' }), notesLabels);
      const manifestBody = forge.createdComments.find((c) => c.body.startsWith(MANIFEST_MARKER))?.body ?? '';

      const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runNotesStep).mockResolvedValue({
        packageNotes: {},
        releaseNotes: { monorepo: 'REGENERATED at merge' },
        files: [],
      });
      vi.mocked(runPublishStep).mockResolvedValue({
        git: { committed: true, tags: [], pushed: true },
      } as unknown as Awaited<ReturnType<typeof runPublishStep>>);
      // The merged tree carries the package at the version the manifest lists, so the publish-path
      // validation against the source passes.
      mergedVersions = { '@scope/core': '1.2.3' };
      await mockForge({
        comments: [{ id: 77, body: manifestBody }],
        pullRequests: { 99: { body, labels: notesLabels } },
      });

      await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

      expect(vi.mocked(runPublishStep).mock.calls[0]?.[2]).toEqual({ monorepo: 'HUMAN NOTES' });
    });

    // Unscoped names, as mention escaping would rewrite an `@scope/` name inside an injected marker.
    function twoPackageOutput(pkgAEntry: string) {
      const changelog = (packageName: string, version: string, description: string) => ({
        packageName,
        version,
        previousVersion: '1.0.0',
        revisionRange: '',
        repoUrl: null,
        entries: [{ type: 'fix', description }],
      });
      return {
        ...createMockVersionOutput([
          { packageName: 'pkg-a', newVersion: '1.1.0' },
          { packageName: 'pkg-b', newVersion: '2.0.0' },
        ]),
        strategy: 'async' as const,
        changelogs: [changelog('pkg-a', '1.1.0', pkgAEntry), changelog('pkg-b', '2.0.0', 'Fix b')],
      };
    }

    /** The second update reads back the body the first rendered, as the next real run would. */
    async function excludedAfterRoundTrip(pkgAEntry: string, liveBody: string): Promise<string[] | undefined> {
      const versionOutput = twoPackageOutput(pkgAEntry);
      const { body } = await update(versionOutput, liveBody);
      await update(versionOutput, body);
      const { runVersionStep } = await import('../../src/steps.js');
      const writeCall = vi.mocked(runVersionStep).mock.calls.at(-1)?.[0] as { exclude?: string[] };
      return writeCall.exclude;
    }

    it('should keep a selection-end marker in a changelog entry from dropping a later unticked row', async () => {
      const priorBody = [
        '<!-- releasekit-selection -->',
        '',
        '- [x] `pkg-a` → 1.1.0 <!-- rk-sel:pkg-a -->',
        '- [ ] `pkg-b` → 2.0.0 <!-- rk-sel:pkg-b -->',
        '',
        '<!-- releasekit-selection-end -->',
      ].join('\n');

      expect(await excludedAfterRoundTrip('Fix a <!-- releasekit-selection-end -->', priorBody)).toEqual(['pkg-b']);
    });

    it('should keep an unticked row marker in a changelog entry from holding a package back', async () => {
      expect(await excludedAfterRoundTrip('Fix a [ ] <!-- rk-sel:pkg-b -->', '')).toEqual([]);
    });

    it('should escape a plain comment opener so it cannot hide later rows', async () => {
      const { body } = await update(twoPackageOutput('Handle <!-- in templates'), '');

      expect(body).toContain('Handle &lt;!-- in templates');
      expect(body).not.toContain('Handle <!--');
    });
  });
});

describe('findLatestMergedStandingPR', () => {
  it('should pick the most recently merged PR even when an older merge was updated more recently', async () => {
    // List order is the API's 'updated' sort - late activity (a comment, a label) on the
    // older merged #42 floats it above the newer merge #77.
    const forge = createFakeForge({
      recentlyClosedPRs: [
        { number: 42, mergedAt: '2024-01-01T00:00:00Z' },
        { number: 80, mergedAt: null },
        { number: 77, mergedAt: '2024-01-02T00:00:00Z' },
      ],
    });

    const result = await findLatestMergedStandingPR(forge, 'release/next');

    expect(result).toBe(77);
  });

  it('should return null when no closed PR from the branch was merged', async () => {
    const forge = createFakeForge({ recentlyClosedPRs: [{ number: 80, mergedAt: null }] });

    const result = await findLatestMergedStandingPR(forge, 'release/next');

    expect(result).toBeNull();
  });
});

describe('runStandingPRPublish', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    vi.resetAllMocks();
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    process.env.GITHUB_TOKEN = 'test-token';
    process.env.GITHUB_EVENT_PATH = '/tmp/test-event.json';
    delete process.env.GITHUB_EVENT_NAME;

    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: { branch: 'release/next', deleteBranchOnMerge: true },
      },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    // The merged tree's on-disk version matches the manifest fixture (@scope/core@1.2.3) so the
    // recompute-and-compare guard passes on the happy paths.
    mergedVersions = { '@scope/core': '1.2.3' };

    setupGit();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('should infer the latest merged standing PR from the API when GITHUB_EVENT_PATH is not set', async () => {
    delete process.env.GITHUB_EVENT_PATH;

    // No manifest comment on the inferred PR - the publish attempt throwing proves the
    // inference resolved #77 and proceeded to publishFromManifest.
    const forge = await mockForge({
      recentlyClosedPRs: [
        { number: 80, mergedAt: null },
        { number: 77, mergedAt: '2024-01-02T00:00:00Z' },
      ],
    });
    const listClosed = vi.spyOn(forge, 'listRecentlyClosedPullRequests');

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/manifest not found/);

    expect(listClosed).toHaveBeenCalledWith('release/next', expect.any(Number));
  });

  it('should fall back to API inference when the event payload has no pull_request (workflow_dispatch)', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ inputs: {} }));

    await mockForge({ recentlyClosedPRs: [{ number: 42, mergedAt: '2024-01-02T00:00:00Z' }] });

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/manifest not found/);
  });

  // The two cases below are failures to resolve a PR, not "nothing to release" - they throw so the
  // JSON envelope reports status:"error" rather than a successful no-op. Contrast with the head-ref
  // and not-merged skips below, which stay null: pull_request:closed fires for every closed PR.
  it('should throw when API inference finds no merged standing PR', async () => {
    delete process.env.GITHUB_EVENT_PATH;

    await mockForge({ recentlyClosedPRs: [{ number: 80, mergedAt: null }] });

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/No merged standing release PR found/);
  });

  it('should throw rather than infer a PR when the event payload is malformed', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue('not json {');

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/Failed to read the GitHub event at \/tmp\/test-event\.json: .*pass --pr explicitly/);
  });

  it('should throw when inference is needed but no GitHub token is available', async () => {
    delete process.env.GITHUB_EVENT_PATH;
    delete process.env.GITHUB_TOKEN;

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/No GitHub context/);
  });

  it('should return null when merged PR head ref does not match release branch', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'feature/something-else' }, number: 42, merged: true },
      }),
    );

    const result = await runStandingPRPublish({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result).toBeNull();
  });

  it('should return null when PR was not merged', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 5, merged: false },
      }),
    );

    const result = await runStandingPRPublish({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result).toBeNull();
  });

  describe('with --pr naming an unmerged PR', () => {
    const options = { projectDir: '/test', verbose: false, quiet: false, json: false };
    const refusal = 'Refusing to publish PR #42: it has not merged. Merge it first, then publish.';

    async function expectNothingPublished(forge: FakeForge) {
      const { runPublishStep } = await import('../../src/steps.js');
      expect(runPublishStep).not.toHaveBeenCalled();
      expect(fakeGit.tagged).toEqual([]);
      expect(forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER))).toEqual([]);
    }

    it('should refuse a dispatch naming a PR the forge reports as open', async () => {
      delete process.env.GITHUB_EVENT_PATH;
      const forge = await mockForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest) }],
        pullRequests: { 42: { body: '', labels: [], merged: false } },
      });

      await expect(runStandingPRPublish(options, 42)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });

    it('should refuse a retry the event reports as merged when the forge reports it open', async () => {
      process.env.GITHUB_EVENT_NAME = 'pull_request';
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          action: 'labeled',
          label: { name: 'release:retry' },
          pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
        }),
      );
      const forge = await mockForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest) }],
        pullRequests: { 42: { body: '', labels: [], merged: false, headRef: 'release/next' } },
      });

      await expect(runStandingPRPublish(options, 42)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });
  });

  describe('with --pr naming a PR that is not the standing PR', () => {
    const options = { projectDir: '/test', verbose: false, quiet: false, json: false };
    const refusal =
      "Refusing to publish PR #42: it is not the standing release PR (its head is 'feat/x', not 'release/next').";

    async function featurePR() {
      return mockForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest) }],
        pullRequests: { 42: { body: '', labels: [], merged: true, headRef: 'feat/x' } },
      });
    }

    async function expectNothingPublished(forge: FakeForge) {
      const { runPublishStep } = await import('../../src/steps.js');
      expect(runPublishStep).not.toHaveBeenCalled();
      expect(fakeGit.tagged).toEqual([]);
      expect(forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER))).toEqual([]);
    }

    it('should refuse a dispatch without posting a report on that PR', async () => {
      delete process.env.GITHUB_EVENT_PATH;
      const forge = await featurePR();

      await expect(runStandingPRPublish(options, 42)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });

    it('should refuse a retry whose event names the standing branch', async () => {
      process.env.GITHUB_EVENT_NAME = 'pull_request';
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          action: 'labeled',
          label: { name: 'release:retry' },
          pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
        }),
      );
      const forge = await featurePR();

      await expect(runStandingPRPublish(options, 42)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });

    it('should refuse a merged-PR event the forge contradicts', async () => {
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
      );
      const forge = await featurePR();

      await expect(runStandingPRPublish(options)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });

    it('should refuse the PR an inferred dispatch picked when the forge says it is not the standing PR', async () => {
      delete process.env.GITHUB_EVENT_PATH;
      const forge = await mockForge({
        recentlyClosedPRs: [{ number: 42, mergedAt: '2024-01-02T00:00:00Z' }],
        comments: [{ id: 1, body: serializeManifest(baseManifest) }],
        pullRequests: { 42: { body: '', labels: [], merged: true, headRef: 'feat/x' } },
      });

      await expect(runStandingPRPublish(options)).rejects.toThrow(refusal);
      await expectNothingPublished(forge);
    });
  });

  it('should throw when manifest comment is missing from merged PR', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    await mockForge({});

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/manifest not found/);
  });

  it('should publish when valid manifest found on merged PR', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    // A manifest in an open PR can still list a per-version notes file.
    const manifest = { ...baseManifest, notesFiles: [...baseManifest.notesFiles, 'release-notes/1.2.3.md'] };
    await mockForge({ comments: [{ id: 1, body: serializeManifest(manifest) }] });

    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    // publishFromManifest regenerates notes against the merged commit set; the publish step must get those, not
    // the manifest's releaseNotes.
    vi.mocked(runNotesStep).mockResolvedValue({
      packageNotes: {},
      releaseNotes: { '@scope/core': '- regenerated at publish time' },
      files: [],
    });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result).not.toBeNull();
    // LLM notes only - changelogs are already in the merged tree.
    expect(vi.mocked(runNotesStep)).toHaveBeenCalledWith(
      expect.objectContaining({ updates: baseManifest.versionOutput.updates }),
      expect.objectContaining({ skipChangelogs: true, skipReleaseNotes: false }),
    );
    expect(vi.mocked(runPublishStep)).toHaveBeenCalledWith(
      expect.objectContaining({ updates: baseManifest.versionOutput.updates }),
      expect.objectContaining({ skipGitCommit: true }),
      { '@scope/core': '- regenerated at publish time' },
    );
    expect(fakeGit.committed).toEqual([]);
    expect(fakeGit.tagged).toEqual([]);
    const { markFeederPreviewsStale } = await import('../../src/preview/stale.js');
    expect(vi.mocked(markFeederPreviewsStale)).toHaveBeenCalledWith(expect.objectContaining({ branch: 'main' }));
  });

  it('should report a release tag origin already has at another commit on the PR', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );
    const forge = await mockForge({ comments: [{ id: 1, body: serializeManifest(baseManifest) }] });
    const [tag] = baseManifest.versionOutput.tags;
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    const collision = createPublishError(PublishErrorCode.GIT_TAG_EXISTS, `Tag ${tag} already exists on origin`);
    const output = {
      dryRun: false,
      git: { committed: false, tags: [], pushed: false },
      npm: [],
      cargo: [],
      pub: [],
      verification: [],
      githubReleases: [],
      publishSucceeded: false,
    };
    vi.mocked(runPublishStep).mockRejectedValue(new PipelineError(collision.message, 'git-commit', output, collision));

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(`Tag ${tag} already exists on origin`);

    const reports = forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER));
    expect(reports).toHaveLength(1);
    expect(reports[0]?.body).toContain('Raise the version in `releasekit.versions.json`');
    expect(reports[0]?.body).not.toContain('release:retry');
  });

  describe('on a push', () => {
    const MERGE_SHA = 'm'.repeat(40);
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    /** Merged standing PR #77, checked out at its merge commit unless `head` names another. */
    async function mergedStandingPR(
      opts: {
        tagged?: boolean;
        failureReport?: boolean;
        mergedMinutesAgo?: number;
        forged?: boolean;
        head?: string;
      } = {},
    ) {
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ ref: 'refs/heads/main', after: 'abc123' }));
      process.env.GITHUB_EVENT_NAME = 'push';
      setupGit({
        headSha: opts.head ?? MERGE_SHA,
        remoteTags: { origin: opts.tagged ? { '@scope/core@v1.2.3': MERGE_SHA } : {} },
      });
      const comments = [
        {
          id: 1,
          prNumber: 77,
          body: serializeManifest(baseManifest),
          ...(opts.forged ? { user: { login: 'attacker', type: 'User' } } : {}),
        },
      ];
      if (opts.failureReport) {
        comments.push({
          id: 2,
          prNumber: 77,
          body: renderFailureReport({
            versionOutput: baseManifest.versionOutput as unknown as Parameters<
              typeof renderFailureReport
            >[0]['versionOutput'],
            failedStage: 'npm-publish',
            errorMessage: 'npm 403',
            recovery: { mode: 'standing-pr', standingPrNumber: 77 },
          }),
        });
      }
      const forge = await mockForge({
        recentlyClosedPRs: [{ number: 77, mergedAt: minutesAgo(opts.mergedMinutesAgo ?? 5) }],
        pullRequests: { 77: { body: '', labels: [], mergeCommitSha: MERGE_SHA } },
        comments,
      });
      const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
        ReturnType<typeof runPublishStep>
      >);
      return { forge, runPublishStep };
    }

    const options = { projectDir: '/test', verbose: false, quiet: false, json: false };
    const publish = () => runStandingPRPublish(options);

    it('should publish the merged standing PR still waiting for its tags', async () => {
      const { runPublishStep } = await mergedStandingPR();

      expect(await publish()).not.toBeNull();

      expect(runPublishStep).toHaveBeenCalledOnce();
    });

    it('should refuse as retryable, with a report, from a checkout past the merge commit', async () => {
      const { forge, runPublishStep } = await mergedStandingPR({ head: 'f'.repeat(40) });

      await expect(publish()).rejects.toThrow(`HEAD is ${'f'.repeat(40)}, not its merge commit ${MERGE_SHA}`);

      expect(runPublishStep).not.toHaveBeenCalled();
      expect(fakeGit.tagged).toEqual([]);
      const report = forge.comments.find((c) => c.prNumber === 77 && c.body.startsWith(FAILURE_MARKER));
      expect(report?.body).toContain('Retrying is safe');
    });

    it.each([
      { state: 'is tagged', opts: { tagged: true } },
      { state: 'has a publish-failure report', opts: { failureReport: true } },
      { state: 'landed past the backstop', opts: { mergedMinutesAgo: 150 } },
    ])('should publish nothing when the release $state', async ({ opts }) => {
      const { runPublishStep } = await mergedStandingPR(opts);

      expect(await publish()).toBeNull();
      expect(await resolveStandingRelease(options)).toBeNull();

      expect(runPublishStep).not.toHaveBeenCalled();
      expect(fakeGit.tagged).toEqual([]);
    });

    it("should refuse, not skip, a merged standing PR whose manifest it can't trust", async () => {
      const { runPublishStep } = await mergedStandingPR({ forged: true });

      await expect(publish()).rejects.toThrow(/posted by 'attacker', not by the bot account that opened #77/);

      expect(runPublishStep).not.toHaveBeenCalled();
    });

    it('should publish nothing when no standing PR has merged', async () => {
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(JSON.stringify({ ref: 'refs/heads/main' }));
      process.env.GITHUB_EVENT_NAME = 'push';
      await mockForge({ recentlyClosedPRs: [{ number: 80, mergedAt: null }] });

      expect(await publish()).toBeNull();
    });

    describe('resolveStandingRelease', () => {
      it('should name the untagged standing release and its merge commit, whatever the checkout', async () => {
        await mergedStandingPR({ head: 'f'.repeat(40) });

        expect(await resolveStandingRelease(options)).toEqual({ pr: 77, mergeSha: MERGE_SHA });
      });

      it('should name the merge commit of the PR it is given, even once tagged', async () => {
        await mergedStandingPR({ tagged: true });

        expect(await resolveStandingRelease(options, 77)).toEqual({ pr: 77, mergeSha: MERGE_SHA });
      });

      it("should name a merged standing PR whose manifest it can't trust, so the publish reports it", async () => {
        await mergedStandingPR({ forged: true });

        expect(await resolveStandingRelease(options)).toEqual({ pr: 77, mergeSha: MERGE_SHA });
      });

      it('should fail for a PR that has not merged', async () => {
        await mockForge({ pullRequests: { 81: { body: '', labels: [] } } });

        await expect(resolveStandingRelease(options, 81)).rejects.toThrow('PR #81 has no merge commit');
      });
    });
  });

  it("should mark previews stale on the merged PR's base branch, not the configured one", async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );
    await mockForge({
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      pullRequests: { 42: { body: '', labels: [], baseRef: 'develop' } },
    });
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const { markFeederPreviewsStale } = await import('../../src/preview/stale.js');
    expect(vi.mocked(markFeederPreviewsStale)).toHaveBeenCalledWith(expect.objectContaining({ branch: 'develop' }));
  });

  it('should refuse as retryable a PR the forge cannot read, whatever the event says', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
    );
    const forge = await mockForge({ comments: [{ id: 1, body: serializeManifest(baseManifest) }] });
    vi.spyOn(forge, 'getPullRequest').mockRejectedValue(new Error('502 Bad Gateway'));

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/PR #42: it could not be read from GitHub \(502 Bad Gateway\)/);

    const { runPublishStep } = await import('../../src/steps.js');
    expect(runPublishStep).not.toHaveBeenCalled();
    expect(fakeGit.tagged).toEqual([]);
    const report = forge.comments.find((c) => c.prNumber === 42 && c.body.startsWith(FAILURE_MARKER));
    expect(report?.body).toContain('release:retry');
  });

  it('should mark previews stale only after deleting the release branch', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );
    await mockForge({
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      pullRequests: { 42: { body: '', labels: [], headSha: MERGED_HEAD } },
    });
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);
    const push = vi.spyOn(fakeGit, 'push');

    await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const { markFeederPreviewsStale } = await import('../../src/preview/stale.js');
    const deleteCall = push.mock.calls.findIndex(([opts]) => opts.ref === ':release/next');
    expect(deleteCall).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(markFeederPreviewsStale).mock.invocationCallOrder[0]).toBeGreaterThan(
      push.mock.invocationCallOrder[deleteCall] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('should refuse to publish when override labels diverge from the manifest', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
    );

    const manifestBody = serializeManifest({ ...baseManifest, schemaVersion: 2, overrideLabels: ['bump:major'] });
    await mockForge({
      comments: [{ id: 1, body: manifestBody }],
      pullRequests: { 42: { body: '', labels: ['bump:minor', 'release'] } },
    });

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/labels changed after the last update/);

    const { runPublishStep } = await import('../../src/steps.js');
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  const publishConfigWithAuthz = async (authorization: Record<string, unknown>) => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: true, authorization } },
      git: { branch: 'main' },
    } as unknown as ReturnType<typeof loadConfig>);
  };

  /** The merged PR as the forge reports it, with `merged_by` in the event naming someone else. */
  const mergedBy = async (login: string, type = 'User'): Promise<FakeForgeSeed> => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: {
          head: { ref: 'release/next' },
          number: 42,
          merged: true,
          merged_by: { login: login === 'admin-user' ? 'rando' : 'admin-user' },
        },
      }),
    );
    return { pullRequests: { 42: { body: '', labels: [], mergedBy: { login, type } } } };
  };

  it('should refuse to publish when the merger is not authorized', async () => {
    await publishConfigWithAuthz({ requiredPermission: 'admin', enforceMergeAuthor: true });
    await mockForge({
      ...(await mergedBy('rando')),
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      actorPermissions: { rando: 'write', 'admin-user': 'admin' },
    });

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/Refusing to publish/);

    const { runPublishStep } = await import('../../src/steps.js');
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should publish when the merger is authorized', async () => {
    await publishConfigWithAuthz({ requiredPermission: 'admin', enforceMergeAuthor: true });
    await mockForge({
      ...(await mergedBy('admin-user')),
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      actorPermissions: { 'admin-user': 'admin' },
    });
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
  });

  it('should not check the merger when enforceMergeAuthor is false', async () => {
    await publishConfigWithAuthz({ requiredPermission: 'admin', enforceMergeAuthor: false });
    await mockForge({
      ...(await mergedBy('rando')),
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      actorPermissions: { rando: 'write' },
    });
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
  });

  it('should publish (fail open) when the merger permission check is unverifiable', async () => {
    await publishConfigWithAuthz({ requiredPermission: 'admin', enforceMergeAuthor: true });
    const forge = await mockForge({
      ...(await mergedBy('someone')),
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
    });
    // Fails open: the merge ruleset is the primary control.
    vi.spyOn(forge, 'getActorPermission').mockRejectedValue(Object.assign(new Error('500'), { status: 500 }));
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
  });

  it("should treat a Bot merger as authorized via the merger's type, without a permission call", async () => {
    await publishConfigWithAuthz({ requiredPermission: 'admin', enforceMergeAuthor: true });
    // A GitHub App login without the [bot] suffix.
    const forge = await mockForge({
      ...(await mergedBy('release-bot', 'Bot')),
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
    });
    const permSpy = vi.spyOn(forge, 'getActorPermission');
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
    expect(permSpy).not.toHaveBeenCalled();
  });

  it('should publish when override labels match the manifest, ignoring non-override labels', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
    );

    const manifestBody = serializeManifest({ ...baseManifest, schemaVersion: 2, overrideLabels: ['bump:major'] });
    await mockForge({
      comments: [{ id: 1, body: manifestBody }],
      pullRequests: { 42: { body: '', labels: ['release', 'bump:major', 'area:ci'] } },
    });

    const { runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });
    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
  });

  it('should skip the override-label check for manifests without overrideLabels (backward compat)', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
    );

    // baseManifest has no overrideLabels.
    await mockForge({
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      pullRequests: { 42: { body: '', labels: ['bump:major'] } },
    });

    const { runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });
    expect(result).not.toBeNull();
    expect(vi.mocked(runPublishStep)).toHaveBeenCalled();
  });

  it('should refuse to publish when the PR is unreadable but the manifest carried override labels', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({ pull_request: { head: { ref: 'release/next' }, number: 42, merged: true } }),
    );

    const manifestBody = serializeManifest({ ...baseManifest, schemaVersion: 2, overrideLabels: ['bump:major'] });
    const forge = await mockForge({ comments: [{ id: 1, body: manifestBody }] });
    vi.spyOn(forge, 'getPullRequest').mockRejectedValue(new Error('API unavailable'));

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/could not be read/);

    const { runPublishStep } = await import('../../src/steps.js');
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should fall back to empty release notes when LLM regeneration fails', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    await mockForge({ comments: [{ id: 1, body: serializeManifest(baseManifest) }] });

    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockRejectedValue(new Error('LLM provider unavailable'));
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    const result = await runStandingPRPublish({
      projectDir: '/test',
      verbose: false,
      quiet: false,
      json: false,
    });

    expect(result).not.toBeNull();
    // The publish stage falls back to the changelog, then GitHub's generated notes, for the release body.
    expect(vi.mocked(runPublishStep)).toHaveBeenCalledWith(
      expect.objectContaining({ updates: baseManifest.versionOutput.updates }),
      expect.objectContaining({ skipGitCommit: true }),
      {},
    );
  });

  it('should delete release branch after publish when deleteBranchOnMerge is true', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    await mockForge({
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      pullRequests: { 42: { body: '', labels: [], headSha: MERGED_HEAD } },
    });

    const { runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    const deleteCalls = branchDeletePushes();
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.ref).toBe(':release/next');
  });

  describe('release branch delete lease', () => {
    async function publishWithMergedHead(headSha: string | undefined) {
      const { readFileSync } = await import('node:fs');
      vi.mocked(readFileSync).mockReturnValue(
        JSON.stringify({
          pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
        }),
      );
      await mockForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest) }],
        pullRequests: { 42: { body: '', labels: [], headSha } },
      });
      const { runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
        ReturnType<typeof runPublishStep>
      >);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());
      const result = await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });
      return { result, logs: logged.mock.calls.map(([line]) => String(line)) };
    }

    it("should delete the branch only while it is still at the merged PR's head", async () => {
      await publishWithMergedHead(MERGED_HEAD);

      expect(branchDeletePushes()).toEqual([
        expect.objectContaining({ ref: ':release/next', forceWithLease: { ref: 'release/next', expect: MERGED_HEAD } }),
      ]);
    });

    it.each([
      ['git sees the move', ' ! [rejected]        (delete) -> release/next (stale info)'],
      [
        'the remote refuses it',
        " ! [remote rejected] (delete) -> release/next (cannot lock ref 'refs/heads/release/next': is at 1111 but expected aaaa)",
      ],
      ['GitHub refuses it', ' ! [remote rejected] (delete) -> release/next (incorrect old value provided)'],
    ])('should keep a branch an update has moved and still finish the publish when %s', async (_case, message) => {
      const push = vi.spyOn(fakeGit, 'push').mockImplementation(async ({ ref }) => {
        if (ref?.startsWith(':')) {
          throw new Error(message);
        }
      });

      const { result, logs } = await publishWithMergedHead(MERGED_HEAD);

      expect(result).toMatchObject({ versionOutput: baseManifest.versionOutput });
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({ ref: ':release/next', forceWithLease: { ref: 'release/next', expect: MERGED_HEAD } }),
      );
      expect(logs.some((l) => l.includes("Kept release branch 'release/next': it has moved since the merge"))).toBe(
        true,
      );
      expect(logs.some((l) => l.includes('Failed to delete release branch'))).toBe(false);
    });

    it("should keep the branch when the merged PR's head commit is unknown", async () => {
      const { logs } = await publishWithMergedHead(undefined);

      expect(branchDeletePushes()).toHaveLength(0);
      expect(logs.some((l) => l.includes("couldn't read PR #42's head commit"))).toBe(true);
    });

    it('should keep the branch when the head commit is not a commit SHA', async () => {
      const { logs } = await publishWithMergedHead('main');

      expect(branchDeletePushes()).toHaveLength(0);
      expect(logs.some((l) => l.includes("PR #42's head 'main' isn't a commit SHA"))).toBe(true);
    });
  });

  it('should skip branch deletion when deleteBranchOnMerge is false', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: { standingPr: { branch: 'release/next', deleteBranchOnMerge: false } },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    await mockForge({
      comments: [{ id: 1, body: serializeManifest(baseManifest) }],
      pullRequests: { 42: { body: '', labels: [], headSha: MERGED_HEAD } },
    });

    const { runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
      ReturnType<typeof runPublishStep>
    >);

    await runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(branchDeletePushes()).toHaveLength(0);
  });

  it('should throw when no GitHub context is available for a merged release PR', async () => {
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_TOKEN;

    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/No GitHub context/);
  });

  it('should throw with actionable message when manifest JSON is malformed', async () => {
    const { readFileSync } = await import('node:fs');
    vi.mocked(readFileSync).mockReturnValue(
      JSON.stringify({
        pull_request: { head: { ref: 'release/next' }, number: 42, merged: true },
      }),
    );

    const badManifest = '<!-- releasekit-manifest -->\n<!-- json {broken -->';
    await mockForge({ comments: [{ id: 1, body: badManifest }] });

    await expect(
      runStandingPRPublish({ projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/invalid or incompatible/);
  });
});

describe('publishFromManifest', () => {
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    vi.resetAllMocks();
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    process.env.GITHUB_TOKEN = 'test-token';

    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: { branch: 'release/next', mergeMethod: 'merge', deleteBranchOnMerge: true },
      },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    mergedVersions = { '@scope/core': '1.2.3' };

    setupGit();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('should throw when no GitHub context is available', async () => {
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_TOKEN;

    await expect(
      publishFromManifest(42, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/No GitHub context/);
  });

  it('should throw when manifest comment is missing from PR', async () => {
    await mockForge({});

    await expect(
      publishFromManifest(42, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/manifest not found/);
  });

  it('should use human-edited notes from the PR body at merge, overriding regenerated notes', async () => {
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({
      packageNotes: {},
      releaseNotes: { '@scope/core': 'REGENERATED at merge' },
      files: [],
    });
    vi.mocked(runPublishStep).mockResolvedValue({
      npm: [],
      cargo: [],
      githubReleases: [],
      git: { committed: true, tags: [], pushed: true },
    } as unknown as Awaited<ReturnType<typeof runPublishStep>>);

    const manifest = { ...baseManifest, versionOutput: withPackageChangelogs(baseManifest.versionOutput) };
    await mockForge({
      comments: [{ id: 77, body: serializeManifest(manifest) }],
      pullRequests: { 99: { body: renderNotesRegion({ '@scope/core': 'EDITED AT MERGE' }), labels: [] } },
    });

    await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(vi.mocked(runPublishStep).mock.calls[0]?.[2]).toMatchObject({ '@scope/core': 'EDITED AT MERGE' });
  });

  it('should publish a sync monorepo notes edit from the PR body', async () => {
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({
      packageNotes: {},
      releaseNotes: { monorepo: 'REGENERATED at merge' },
      files: [],
    });
    vi.mocked(runPublishStep).mockResolvedValue({
      npm: [],
      cargo: [],
      githubReleases: [],
      git: { committed: true, tags: [], pushed: true },
    } as unknown as Awaited<ReturnType<typeof runPublishStep>>);

    const manifest = {
      ...baseManifest,
      versionOutput: {
        ...baseManifest.versionOutput,
        strategy: 'sync' as const,
        tags: ['v1.2.3'],
        changelogs: [
          {
            packageName: 'monorepo',
            version: '1.2.3',
            previousVersion: '1.2.2',
            revisionRange: 'v1.2.2..v1.2.3',
            repoUrl: null,
            entries: [],
          },
        ],
      },
    };
    await mockForge({
      comments: [{ id: 77, body: serializeManifest(manifest) }],
      pullRequests: { 99: { body: renderNotesRegion({ monorepo: 'EDITED SYNC NOTES' }), labels: [] } },
    });

    await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(vi.mocked(runPublishStep).mock.calls[0]?.[2]).toEqual({ monorepo: 'EDITED SYNC NOTES' });
  });

  it('should not publish other regions or the footer as notes when a region lost its end marker', async () => {
    const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runNotesStep).mockResolvedValue({
      packageNotes: {},
      releaseNotes: { '@scope/a': 'REGENERATED A', '@scope/b': 'REGENERATED B' },
      files: [],
    });
    vi.mocked(runPublishStep).mockResolvedValue({
      npm: [],
      cargo: [],
      githubReleases: [],
      git: { committed: true, tags: [], pushed: true },
    } as unknown as Awaited<ReturnType<typeof runPublishStep>>);
    mergedVersions = { '@scope/a': '1.0.0', '@scope/b': '2.0.0' };

    await mockForge({
      comments: [{ id: 77, body: serializeManifest({ ...baseManifest, versionOutput: twoPackageOutput() }) }],
      pullRequests: { 99: { body: bodyMissingEndMarker(), labels: [] } },
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());

    await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(vi.mocked(runPublishStep).mock.calls[0]?.[2]).toEqual({ '@scope/a': 'REGENERATED A', '@scope/b': 'EDIT B' });
    expect(logged.mock.calls.map(([line]) => String(line))).toContainEqual(
      expect.stringContaining('`@scope/a` is missing its end marker'),
    );
  });

  it('should refuse a manifest without changelogs before tagging or publishing anything', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    const { changelogs: _changelogs, ...versionOutput } = baseManifest.versionOutput;
    await mockForge({
      comments: [{ id: 77, body: rawManifestComment({ ...baseManifest, versionOutput }) }],
      pullRequests: { 99: { body: renderNotesRegion({ '@scope/core': 'EDITED AT MERGE' }), labels: [] } },
    });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow('is invalid or incompatible');
    expect(runPublishStep).not.toHaveBeenCalled();
    expect(fakeGit.tagged).toHaveLength(0);
  });

  it('should refuse to publish when a forged manifest bumps a version beyond the merged source', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: createMockVersionOutput([{ packageName: '@scope/core', newVersion: '9.9.9' }]),
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/does not match what was merged/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse to publish when a forged manifest adds a package absent from the merged source', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: createMockVersionOutput([
        { packageName: '@scope/core', newVersion: '1.2.3' },
        { packageName: '@scope/rogue', newVersion: '1.0.0' },
      ]),
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/not in the workspace at the merged commit/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse to publish a manifest carrying a rogue tag that encodes no published version', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        tags: ['@scope/core@v1.2.3', 'v99.99.99'],
      },
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/does not correspond to any package\/version being published/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse a rogue tag that embeds a validated version (digit or prerelease suffix)', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        // `v1.2.3-evil` embeds `1.2.3` but is a different (prerelease) version; the bounded match must
        // reject a `-`/`+`/digit suffix, not just a trailing digit.
        tags: ['@scope/core@v1.2.3', '@scope/core@v1.2.3-evil'],
      },
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/does not correspond to any package\/version being published/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse a tag whose scoped package is not among those being published', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: {
        ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]),
        tags: ['@scope/core@v1.2.3', '@scope/evil@v1.2.3'],
      },
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/is not among the packages being published/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse a manifest that clears updates but still injects rogue tags', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    mergedVersions = { '@scope/core': '1.2.3' };
    const forged = {
      ...baseManifest,
      versionOutput: {
        ...createMockVersionOutput([]),
        // Tag validation must not be skipped, else the publish step would tag and push these.
        tags: ['@scope/evil@v1.2.3'],
      },
    };
    await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/does not correspond to any package\/version being published/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse to publish when the manifest comment is not authored by the bot', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    await mockForge({
      comments: [{ id: 77, body: serializeManifest(baseManifest), user: { login: 'attacker', type: 'User' } }],
    });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/posted by 'attacker', not by the bot account that opened #99/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse a manifest someone other than its bot last edited', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    await mockForge({
      comments: [{ id: 77, body: serializeManifest(baseManifest), editor: { login: 'rando', type: 'User' } }],
    });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/Refusing to publish PR #99\. The release manifest on #99 was last edited by 'rando'/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should refuse a manifest posted by a bot other than the one that opened the PR', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    await mockForge({
      comments: [{ id: 77, body: serializeManifest(baseManifest), user: { login: 'echo-app[bot]', type: 'Bot' } }],
    });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(
      /posted by 'echo-app\[bot\]', not by the bot account that opened #99 \(opened by 'github-actions\[bot\]'\)/,
    );
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  it('should prefer the bot-authored manifest over a pre-seeded human-authored one', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    vi.mocked(runPublishStep).mockResolvedValue({
      npm: [],
      cargo: [],
      githubReleases: [],
      git: { committed: true, tags: [], pushed: true },
    } as unknown as Awaited<ReturnType<typeof runPublishStep>>);
    const forged = {
      ...baseManifest,
      versionOutput: createMockVersionOutput([{ packageName: '@scope/core', newVersion: '9.9.9' }]),
    };
    await mockForge({
      comments: [
        { id: 1, body: serializeManifest(forged), user: { login: 'attacker', type: 'User' } },
        { id: 2, body: serializeManifest(baseManifest), user: { login: 'github-actions[bot]', type: 'Bot' } },
      ],
    });

    await publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });

    expect(vi.mocked(runPublishStep).mock.calls[0]?.[0]).toMatchObject({
      updates: [expect.objectContaining({ packageName: '@scope/core', newVersion: '1.2.3' })],
    });
  });

  it('should refuse to publish when the manifest baseSha is not an ancestor of HEAD', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    setupGit({ ancestors: () => false });
    await mockForge({ comments: [{ id: 77, body: serializeManifest(baseManifest) }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/is not an ancestor of/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  describe('when the merged head differs from the manifest headSha', () => {
    const MANIFEST_HEAD = 'b'.repeat(40);
    const MERGE_COMMIT = 'c'.repeat(40);

    function packageJsonAt(ref: string, name: string, version: string) {
      return { [`${ref}:packages/${name}/package.json`]: JSON.stringify({ name, version }) };
    }

    /** The merge bumps `@scope/core` to 1.2.3 and `@scope/extra` to 2.0.0. */
    function mergeBumpingCoreAndExtra() {
      setupGit({
        headSha: MERGE_COMMIT,
        files: {
          ...packageJsonAt(MERGE_COMMIT, '@scope/core', '1.2.3'),
          ...packageJsonAt(`${MERGE_COMMIT}^1`, '@scope/core', '1.2.2'),
          ...packageJsonAt(MERGE_COMMIT, '@scope/extra', '2.0.0'),
          ...packageJsonAt(`${MERGE_COMMIT}^1`, '@scope/extra', '1.0.0'),
        },
      });
      mergedVersions = { '@scope/core': '1.2.3', '@scope/extra': '2.0.0' };
    }

    async function publishMerged(manifest: StandingPRManifest, mergedHead: string) {
      const forge = await mockForge({
        comments: [{ id: 77, body: serializeManifest(manifest) }],
        pullRequests: { 99: { body: '', labels: [], headSha: mergedHead, mergeCommitSha: MERGE_COMMIT } },
      });
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());
      const run = publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false });
      return { run, forge, warnings: () => logged.mock.calls.map(([line]) => String(line)) };
    }

    it('should publish without a warning when the merged head matches', async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      mergeBumpingCoreAndExtra();

      const { run, warnings } = await publishMerged({ ...baseManifest, headSha: MERGED_HEAD }, MERGED_HEAD);
      await run;

      expect(vi.mocked(runPublishStep)).toHaveBeenCalledOnce();
      expect(warnings()).not.toContainEqual(expect.stringContaining('release manifest describes'));
    });

    it('should publish and warn when the manifest still lists every package the merge bumps', async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      mergeBumpingCoreAndExtra();
      const manifest = {
        ...baseManifest,
        headSha: MANIFEST_HEAD,
        versionOutput: createMockVersionOutput([
          { packageName: '@scope/core', newVersion: '1.2.3' },
          { packageName: '@scope/extra', newVersion: '2.0.0' },
        ]),
      };

      const { run, warnings } = await publishMerged(manifest, MERGED_HEAD);
      await run;

      expect(vi.mocked(runPublishStep)).toHaveBeenCalledOnce();
      expect(warnings()).toContainEqual(
        expect.stringContaining(`merged head ${MERGED_HEAD}, but its release manifest describes ${MANIFEST_HEAD}`),
      );
    });

    it('should refuse before tagging or publishing when the merge bumps a package the manifest omits', async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      mergeBumpingCoreAndExtra();

      const { run, forge } = await publishMerged({ ...baseManifest, headSha: MANIFEST_HEAD }, MERGED_HEAD);

      await expect(run).rejects.toThrow(
        `Refusing to publish: PR #99 merged head ${MERGED_HEAD}, but its release manifest describes ` +
          `${MANIFEST_HEAD}. The merge bumps '@scope/extra', which the manifest doesn't list`,
      );
      expect(fakeGit.tagged).toHaveLength(0);
      expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
      expect(forge.comments.filter((c) => c.prNumber === 99 && c.body.startsWith(FAILURE_MARKER))).toHaveLength(1);
    });

    it('should count a sync root bump the manifest lists as covered', async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      mergeBumpingCoreAndExtra();
      const versionOutput = createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3' }]);
      const manifest = {
        ...baseManifest,
        headSha: MANIFEST_HEAD,
        versionOutput: {
          ...versionOutput,
          updates: [
            ...versionOutput.updates,
            { packageName: '@scope/extra', newVersion: '2.0.0', filePath: 'package.json', isRoot: true },
          ],
        },
      };

      const { run } = await publishMerged(manifest, MERGED_HEAD);
      await run;

      expect(vi.mocked(runPublishStep)).toHaveBeenCalledOnce();
    });

    it("should not parse a package's other manifests once one carries its version", async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      const virtualWorkspace = '[workspace]\nmembers = ["crates/*"]\n';
      setupGit({
        headSha: MERGE_COMMIT,
        files: {
          ...packageJsonAt(MERGE_COMMIT, '@scope/core', '1.2.3'),
          ...packageJsonAt(`${MERGE_COMMIT}^1`, '@scope/core', '1.2.2'),
          ...packageJsonAt(MERGE_COMMIT, '@scope/napi', '1.0.0'),
          ...packageJsonAt(`${MERGE_COMMIT}^1`, '@scope/napi', '1.0.0'),
          [`${MERGE_COMMIT}:packages/@scope/napi/Cargo.toml`]: virtualWorkspace,
          [`${MERGE_COMMIT}^1:packages/@scope/napi/Cargo.toml`]: virtualWorkspace,
        },
      });
      mergedVersions = { '@scope/core': '1.2.3', '@scope/napi': '1.0.0' };

      const { run } = await publishMerged({ ...baseManifest, headSha: MANIFEST_HEAD }, MERGED_HEAD);
      await run;

      expect(vi.mocked(runPublishStep)).toHaveBeenCalledOnce();
    });

    it('should publish as before when the manifest has no headSha', async () => {
      const { runPublishStep } = await import('../../src/steps.js');
      mergeBumpingCoreAndExtra();

      const { run, warnings } = await publishMerged(baseManifest, MERGED_HEAD);
      await run;

      expect(vi.mocked(runPublishStep)).toHaveBeenCalledOnce();
      expect(warnings()).not.toContainEqual(expect.stringContaining('release manifest describes'));
    });
  });

  it('should refuse to publish a manifest whose schemaVersion is absent', async () => {
    const { runPublishStep } = await import('../../src/steps.js');
    const noVersion = serializeManifest({ ...baseManifest, schemaVersion: undefined as unknown as 1 });
    await mockForge({ comments: [{ id: 77, body: noVersion }] });

    await expect(
      publishFromManifest(99, { projectDir: '/test', verbose: false, quiet: false, json: false }),
    ).rejects.toThrow(/schema version undefined is incompatible/);
    expect(vi.mocked(runPublishStep)).not.toHaveBeenCalled();
  });

  describe('refusal report', () => {
    const options = { projectDir: '/test', verbose: false, quiet: false, json: false };

    function reportsOn(forge: FakeForge, prNumber: number) {
      return forge.comments.filter((c) => c.prNumber === prNumber && c.body.startsWith(FAILURE_MARKER));
    }

    async function expectRefusedWithReport(forge: FakeForge, reason: RegExp) {
      const { runPublishStep } = await import('../../src/steps.js');
      const refusal = publishFromManifest(99, options);
      await expect(refusal).rejects.toThrow(reason);
      await expect(refusal).rejects.not.toThrow(/merge again|Re-run 'standing-pr update'/);
      expect(runPublishStep).not.toHaveBeenCalled();
      expect(fakeGit.tagged).toEqual([]);
      const reports = reportsOn(forge, 99);
      expect(reports).toHaveLength(1);
      const body = reports[0]?.body ?? '';
      expect(body).toMatch(reason);
      expect(body).toContain("Retrying won't help");
      expect(body).toContain(
        'Restore `releasekit.versions.json` and the changelogs to their state before this release',
      );
      expect(body).not.toContain('merge again');
      return body;
    }

    it('should report a manifest that does not match the merged source', async () => {
      const forged = {
        ...baseManifest,
        versionOutput: createMockVersionOutput([{ packageName: '@scope/core', newVersion: '9.9.9' }]),
      };
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

      const body = await expectRefusedWithReport(forge, /does not match what was merged/);

      expect(body).toContain('**0/1 package(s) published.**');
      expect(body).toContain('| `@scope/core` | 9.9.9 | ⏸ not attempted |');
    });

    it('should report a baseSha that is not an ancestor of HEAD', async () => {
      setupGit({ ancestors: () => false });
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(baseManifest) }] });

      const body = await expectRefusedWithReport(forge, /is not an ancestor of/);

      expect(body).toContain('**0/1 package(s) published.**');
    });

    it('should report override labels that changed after the last update', async () => {
      const manifest = { ...baseManifest, schemaVersion: 2 as const, overrideLabels: ['bump:major'] };
      const forge = await mockForge({
        comments: [{ id: 77, body: serializeManifest(manifest) }],
        pullRequests: { 99: { body: '', labels: ['bump:minor'] } },
      });

      const body = await expectRefusedWithReport(forge, /labels changed after the last update/);

      expect(body).toContain('**0/1 package(s) published.**');
    });

    it('should report a merger without the required permission', async () => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ci: {
          standingPr: {
            branch: 'release/next',
            authorization: { requiredPermission: 'admin', enforceMergeAuthor: true },
          },
        },
        git: { branch: 'main' },
      } as unknown as ReturnType<typeof loadConfig>);
      const forge = await mockForge({
        comments: [{ id: 77, body: serializeManifest(baseManifest) }],
        pullRequests: { 99: { body: '', labels: [], mergedBy: { login: 'rando', type: 'User' } } },
        actorPermissions: { rando: 'write' },
      });

      const body = await expectRefusedWithReport(forge, /merged by 'rando'/);

      expect(body).toContain('**0/1 package(s) published.**');
    });

    it('should name the PR when the manifest is missing', async () => {
      const forge = await mockForge({});

      const body = await expectRefusedWithReport(forge, /manifest not found on PR #99/);

      expect(body).toContain('## ❌ Release from #99 was refused');
      expect(body).not.toContain('Package ledger');
    });

    it('should name the PR when the manifest was not written by the bot', async () => {
      const forge = await mockForge({
        comments: [{ id: 77, body: serializeManifest(baseManifest), user: { login: 'attacker', type: 'User' } }],
      });

      const body = await expectRefusedWithReport(forge, /not by the bot account that opened #99/);

      expect(body).toContain('## ❌ Release from #99 was refused');
      expect(body).not.toContain('@scope/core');
    });

    it('should update the same report when the publish is refused again', async () => {
      setupGit({ ancestors: () => false });
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(baseManifest) }] });

      await expect(publishFromManifest(99, options)).rejects.toThrow(/is not an ancestor of/);
      await expect(publishFromManifest(99, options)).rejects.toThrow(/is not an ancestor of/);

      expect(reportsOn(forge, 99)).toHaveLength(1);
      expect(forge.updatedComments).toHaveLength(1);
    });

    it('should report a listed file that is not a package manifest', async () => {
      const manifest = {
        ...baseManifest,
        versionOutput: {
          ...baseManifest.versionOutput,
          updates: baseManifest.versionOutput.updates.map((u) => ({
            ...u,
            files: ['packages/@scope/core/README.md'],
          })),
        },
      };
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(manifest) }] });

      const body = await expectRefusedWithReport(forge, /can't be read as a package manifest/);

      expect(body).toContain('**0/1 package(s) published.**');
    });

    it('should escape what a forged manifest puts in the report', async () => {
      mergedVersions = { '@scope/core': '1.2.3 @org/team --> x' };
      const forged = {
        ...baseManifest,
        versionOutput: {
          ...createMockVersionOutput([{ packageName: '@scope/core', newVersion: '1.2.3 @org/team --> x' }]),
          tags: ['v9.9.9 ``` <!-- releasekit-publish-failure-status: resolved -->'],
        },
      };
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(forged) }] });

      const body = await expectRefusedWithReport(forge, /does not correspond to any package/);

      expect(body).toContain('| 1.2.3 \\@org/team --> x |');
      expect(body).toContain('## ❌ Release of v1.2.3 \\@org/team --> x was refused');
      expect(body).toContain('````');
      expect(body).not.toContain('<!-- releasekit-publish-failure-status: resolved');
      expect((await detectUnresolvedFailure(forge, 99))?.previousLabel).toBe('v1.2.3 @org/team --> x');
    });

    it('should keep the report from an earlier publish attempt when a retry is refused', async () => {
      const earlier = renderFailureReport({
        versionOutput: baseManifest.versionOutput as unknown as Parameters<
          typeof renderFailureReport
        >[0]['versionOutput'],
        publishOutput: {
          dryRun: false,
          git: { committed: true, tags: [], pushed: true },
          npm: [
            {
              packageName: '@scope/core',
              updatePackageName: '@scope/core',
              version: '1.2.3',
              registry: 'npm',
              success: true,
              skipped: false,
            },
          ],
          cargo: [],
          verification: [],
          githubReleases: [],
          publishSucceeded: false,
        },
        failedStage: 'github-release',
        errorMessage: 'GitHub 502',
        recovery: { mode: 'standing-pr', standingPrNumber: 99 },
      });
      setupGit({ ancestors: () => false });
      const forge = await mockForge({
        comments: [
          { id: 77, body: serializeManifest(baseManifest) },
          { id: 78, prNumber: 99, body: earlier },
        ],
      });

      await expect(publishFromManifest(99, options)).rejects.toThrow(/is not an ancestor of/);

      expect(reportsOn(forge, 99).map((c) => c.body)).toEqual([earlier]);
    });

    it('should keep the retry advice when the PR could not be read to check override labels', async () => {
      const manifest = { ...baseManifest, schemaVersion: 2 as const, overrideLabels: ['bump:major'] };
      const forge = await mockForge({ comments: [{ id: 77, body: serializeManifest(manifest) }] });
      vi.spyOn(forge, 'getPullRequest').mockRejectedValue(new Error('API unavailable'));

      await expect(publishFromManifest(99, options)).rejects.toThrow(/could not be read/);

      const body = reportsOn(forge, 99)[0]?.body ?? '';
      expect(body).toContain('release:retry');
      expect(body).toContain('Retrying is safe');
      expect(body).not.toContain("Retrying won't help");
    });
  });

  describe('the merger, read from the forge', () => {
    const options = { projectDir: '/test', verbose: false, quiet: false, json: false };
    const manifestComment = { id: 77, body: serializeManifest(baseManifest) };

    beforeEach(async () => {
      const { loadConfig } = await import('@releasekit/config');
      vi.mocked(loadConfig).mockReturnValue({
        ci: {
          standingPr: {
            branch: 'release/next',
            authorization: { requiredPermission: 'admin', enforceMergeAuthor: true },
          },
        },
        git: { branch: 'main' },
      } as unknown as ReturnType<typeof loadConfig>);
    });

    it('should refuse a PR the forge reports was merged by an unauthorized user', async () => {
      await mockForge({
        comments: [manifestComment],
        pullRequests: { 99: { body: '', labels: [], mergedBy: { login: 'rando', type: 'User' } } },
        actorPermissions: { rando: 'write' },
      });

      await expect(publishFromManifest(99, options)).rejects.toThrow(/merged by 'rando'/);

      const { runPublishStep } = await import('../../src/steps.js');
      expect(runPublishStep).not.toHaveBeenCalled();
    });

    it('should publish a PR the forge reports was merged by an authorized user', async () => {
      await mockForge({
        comments: [manifestComment],
        pullRequests: { 99: { body: '', labels: [], mergedBy: { login: 'admin-user', type: 'User' } } },
        actorPermissions: { 'admin-user': 'admin' },
      });
      const { runNotesStep, runPublishStep } = await import('../../src/steps.js');
      vi.mocked(runNotesStep).mockResolvedValue({ packageNotes: {}, releaseNotes: {}, files: [] });
      vi.mocked(runPublishStep).mockResolvedValue({ publishSucceeded: true } as unknown as Awaited<
        ReturnType<typeof runPublishStep>
      >);

      await publishFromManifest(99, options);

      expect(runPublishStep).toHaveBeenCalled();
    });

    it('should refuse as retryable when the forge cannot read the merged PR', async () => {
      const forge = await mockForge({ comments: [manifestComment] });
      vi.spyOn(forge, 'getPullRequest').mockRejectedValue(new Error('API unavailable'));

      await expect(publishFromManifest(99, options)).rejects.toThrow(/could not be read from GitHub/);

      const { runPublishStep } = await import('../../src/steps.js');
      expect(runPublishStep).not.toHaveBeenCalled();
      const report = forge.comments.find((c) => c.prNumber === 99 && c.body.startsWith(FAILURE_MARKER));
      expect(report?.body).toContain('Retrying is safe');
      expect(report?.body).not.toContain("Retrying won't help");
    });

    it('should refuse without retry advice when the forge reports no merger', async () => {
      const forge = await mockForge({ comments: [manifestComment], pullRequests: { 99: { body: '', labels: [] } } });

      await expect(publishFromManifest(99, options)).rejects.toThrow(/reports no merger/);

      const report = forge.comments.find((c) => c.prNumber === 99 && c.body.startsWith(FAILURE_MARKER));
      expect(report?.body).toContain("Retrying won't help");
    });
  });
});

describe('runStandingPRMerge', () => {
  const originalEnv = { ...process.env };
  const options = { projectDir: '/test', verbose: false, quiet: false, json: false };

  function mergeableForge(seed: FakeForgeSeed = {}) {
    return mockForge({
      standingPR: openStandingPR(42),
      comments: [{ id: 1, body: serializeManifest({ ...baseManifest, headSha: MERGED_HEAD }) }],
      ...seed,
    });
  }

  beforeEach(async () => {
    vi.resetAllMocks();
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    process.env.GITHUB_TOKEN = 'test-token';

    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: { branch: 'release/next', mergeMethod: 'merge', deleteBranchOnMerge: true },
      },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    mergedVersions = { '@scope/core': '1.2.3' };

    setupGit();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('should throw when no GitHub context available', async () => {
    delete process.env.GITHUB_REPOSITORY;
    delete process.env.GITHUB_TOKEN;

    await expect(runStandingPRMerge(options)).rejects.toThrow(/No GitHub context/);
  });

  it('should return null when no open standing PR found', async () => {
    const forge = await mockForge({ standingPR: null });

    const result = await runStandingPRMerge(options);

    expect(result).toBeNull();
    expect(forge.mergedPullRequests).toHaveLength(0);
  });

  it('should call pulls.merge with mergeMethod from config', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: { branch: 'release/next', mergeMethod: 'squash', deleteBranchOnMerge: true },
      },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    const forge = await mergeableForge();

    await runStandingPRMerge(options);

    expect(forge.mergedPullRequests).toEqual([{ prNumber: 42, method: 'squash', sha: MERGED_HEAD }]);
  });

  it('should default to merge method when config omits mergeMethod', async () => {
    const { loadConfig } = await import('@releasekit/config');
    vi.mocked(loadConfig).mockReturnValue({
      ci: {
        standingPr: { branch: 'release/next' },
      },
      git: { branch: 'main' },
    } as ReturnType<typeof loadConfig>);

    const forge = await mergeableForge();

    await runStandingPRMerge(options);

    expect(forge.mergedPullRequests).toContainEqual(expect.objectContaining({ method: 'merge' }));
  });

  it('should throw clear error message on 405 response', async () => {
    const forge = await mergeableForge();
    vi.spyOn(forge, 'mergePullRequest').mockRejectedValue({
      status: 405,
      response: { data: { message: 'Required status checks have not passed' } },
    });

    await expect(runStandingPRMerge(options)).rejects.toThrow(
      /GitHub rejected the merge \(Required status checks have not passed\)/,
    );
  });

  it('should say the release branch moved when GitHub refuses the pinned head', async () => {
    const forge = await mergeableForge();
    vi.spyOn(forge, 'mergePullRequest').mockRejectedValue({ status: 409 });

    await expect(runStandingPRMerge(options)).rejects.toThrow(
      /'release\/next' has moved since the release manifest was written/,
    );
  });

  it('should re-throw other errors unchanged', async () => {
    const forge = await mergeableForge();
    const originalError = new Error('Network error');
    vi.spyOn(forge, 'mergePullRequest').mockRejectedValue(originalError);

    await expect(runStandingPRMerge(options)).rejects.toThrow('Network error');
  });

  it('should leave the release branch for the publish to delete', async () => {
    await mergeableForge();

    const result = await runStandingPRMerge(options);

    expect(result).toEqual({ merged: true, prNumber: 42 });
    expect(branchDeletePushes()).toHaveLength(0);
  });

  describe('refusal report', () => {
    function reportOn(forge: FakeForge): string {
      return forge.comments.find((c) => c.prNumber === 42 && c.body.startsWith(FAILURE_MARKER))?.body ?? '';
    }

    it('should post one with the update remedy when the manifest is not the bot one', async () => {
      const forge = await mergeableForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest), user: { login: 'attacker', type: 'User' } }],
      });

      await expect(runStandingPRMerge(options)).rejects.toThrow(
        /not by the bot account that opened #42.*Re-run 'standing-pr update' to regenerate it/,
      );

      expect(forge.mergedPullRequests).toHaveLength(0);
      const body = reportOn(forge);
      expect(body).toContain('## ❌ Release from #42 was refused');
      expect(body).toContain('**Nothing was merged.**');
      expect(body).toContain(
        'Run `releasekit standing-pr update` to regenerate the release manifest, then merge again',
      );
      expect(body).not.toContain('release:retry');
    });

    it('should list the release when the override labels changed', async () => {
      const forge = await mergeableForge({
        standingPR: openStandingPR(42, ['bump:minor']),
        comments: [{ id: 1, body: serializeManifest({ ...baseManifest, schemaVersion: 2, overrideLabels: [] }) }],
        pullRequests: { 42: { body: '', labels: ['bump:minor'] } },
      });

      await expect(runStandingPRMerge(options)).rejects.toThrow(/labels changed after the last update/);

      expect(forge.mergedPullRequests).toHaveLength(0);
      expect(reportOn(forge)).toContain(
        '**0/1 package(s) published.** The merge was refused, so nothing was merged, tagged or published.',
      );
    });

    it('should not read as an unfinished release once the PR merges', async () => {
      const forge = await mergeableForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest), user: { login: 'attacker', type: 'User' } }],
      });
      await expect(runStandingPRMerge(options)).rejects.toThrow(/not by the bot account/);

      expect(reportOn(forge)).not.toBe('');
      expect(await detectUnresolvedFailure(forge, 42)).toBeNull();
    });

    it('should be replaced by the publish refusal after the PR merges', async () => {
      const forge = await mergeableForge({
        comments: [{ id: 1, body: serializeManifest(baseManifest), user: { login: 'attacker', type: 'User' } }],
      });
      await expect(runStandingPRMerge(options)).rejects.toThrow(/not by the bot account/);

      await expect(publishFromManifest(42, options)).rejects.toThrow(/not by the bot account/);

      expect(forge.comments.filter((c) => c.prNumber === 42 && c.body.startsWith(FAILURE_MARKER))).toHaveLength(1);
      expect(reportOn(forge)).toContain(
        'Restore `releasekit.versions.json` and the changelogs to their state before this release',
      );
      expect(await detectUnresolvedFailure(forge, 42)).toMatchObject({ refused: true });
    });
  });
});
