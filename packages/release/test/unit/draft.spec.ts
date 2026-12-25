import type { VersionOutput } from '@releasekit/core';
import { type CommentAuthor, createFakeForge, type FakeForge, type FakeForgeSeed } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAILURE_MARKER } from '../../src/failure-report/failure-report.js';
import { DRAFT_LABEL } from '../../src/publish-authorization.js';
import { serializeManifest } from '../../src/standing-pr/standing-pr.js';

const mockForgeFor = vi.fn();
vi.mock('../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/github.js')>()),
  forgeFor: (...args: unknown[]) => mockForgeFor(...args),
}));

const mockRunRelease = vi.fn();
vi.mock('../../src/release.js', () => ({
  runRelease: (...args: unknown[]) => mockRunRelease(...args),
}));

let headSha = 'sha-draft';
vi.mock('@releasekit/git', () => ({
  createGitCli: () => ({ headSha: async () => headSha }),
}));

vi.mock('@releasekit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@releasekit/core')>();
  return { ...actual, info: vi.fn(), success: vi.fn(), warn: vi.fn() };
});

beforeEach(() => {
  vi.stubEnv('GITHUB_REPOSITORY', 'o/r');
  vi.stubEnv('GITHUB_TOKEN', 'ghs_workflow');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const versionOutput: VersionOutput = {
  dryRun: false,
  updates: [{ packageName: '@scope/core', newVersion: '1.2.0', filePath: 'packages/core/package.json' }],
  changelogs: [
    {
      packageName: '@scope/core',
      version: '1.2.0',
      previousVersion: '1.1.0',
      revisionRange: 'v1.1.0..HEAD',
      repoUrl: null,
      entries: [],
    },
  ],
  commitMessage: 'chore: release 1.2.0',
  tags: ['v1.2.0'],
};

const manifest = {
  schemaVersion: 2 as const,
  versionOutput,
  releaseNotes: {},
  notesFiles: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  baseSha: 'sha-draft',
};
const draftMarker = '<!-- releasekit-draft-manifest -->';
const validManifestComment = serializeManifest(manifest, draftMarker);
const botAuthor: CommentAuthor = { login: 'github-actions[bot]', type: 'Bot' };
const humanAuthor: CommentAuthor = { login: 'attacker', type: 'User' };

const baseOptions = {
  dryRun: false,
  sync: false,
  skipNotes: false,
  skipPublish: false,
  skipGit: false,
  skipGithubRelease: false,
  skipVerification: false,
  json: false,
  verbose: false,
  quiet: false,
  projectDir: '/p',
};

describe('runReleaseDraft', () => {
  let runReleaseDraft: typeof import('../../src/draft/draft.js').runReleaseDraft;
  let forge: FakeForge;

  beforeEach(async () => {
    vi.clearAllMocks();
    headSha = 'sha-draft';
    forge = createFakeForge();
    mockForgeFor.mockReturnValue(forge);
    mockRunRelease.mockResolvedValue({
      versionOutput,
      notesGenerated: true,
      releaseNotes: { '@scope/core': '- a new feature' },
    });
    const mod = await import('../../src/draft/draft.js');
    runReleaseDraft = mod.runReleaseDraft;
  });

  it('should compute in dry-run so the working tree is never mutated', async () => {
    await runReleaseDraft(baseOptions);
    expect(mockRunRelease).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
  });

  it('should open a labelled draft issue carrying the editable notes and a manifest comment', async () => {
    await runReleaseDraft(baseOptions);

    expect(forge.createdIssues).toHaveLength(1);
    const issue = forge.createdIssues[0];
    expect(issue.labels).toEqual([DRAFT_LABEL]);
    expect(issue.body).toContain('@scope/core');
    expect(issue.body).toContain('- a new feature');
    const created = await forge.findComment(42, draftMarker);
    expect(created).not.toBeNull();
  });

  it('should fail before opening an issue when the manifest would be too large to publish', async () => {
    mockRunRelease.mockResolvedValue({
      versionOutput,
      notesGenerated: true,
      releaseNotes: { '@scope/core': 'a'.repeat(1_000_000) },
    });

    await expect(runReleaseDraft(baseOptions)).rejects.toThrow(/over the 1000000-byte limit for publishing/);
    expect(forge.createdIssues).toEqual([]);
  });

  it('should reuse the existing open draft issue (with a manifest comment) instead of stacking a new one', async () => {
    const seeded = createFakeForge({
      openIssues: [{ number: 7, url: 'u', labels: [DRAFT_LABEL] }],
      // A real draft carries a decodable, bot-authored manifest comment - that's what marks it as ours to reuse.
      comments: [{ id: 1, body: validManifestComment, prNumber: 7, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft(baseOptions);

    expect(seeded.createdIssues).toHaveLength(0);
    expect(seeded.updatedIssues.map((u) => u.issueNumber)).toContain(7);
  });

  it('should reuse the bot draft when a newer issue was labelled by hand', async () => {
    const seeded = createFakeForge({
      openIssues: [
        { number: 7, url: 'u7', labels: [DRAFT_LABEL] },
        { number: 8, url: 'u8', labels: [DRAFT_LABEL] },
      ],
      issues: {
        8: { body: 'hand-written', title: 'mine', labels: [DRAFT_LABEL], isPullRequest: false, author: humanAuthor },
      },
      comments: [{ id: 1, body: validManifestComment, prNumber: 7, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft(baseOptions);

    expect(seeded.createdIssues).toHaveLength(0);
    expect(seeded.updatedIssues.map((u) => u.issueNumber)).toEqual([7]);
    expect(seeded.upsertedComments.map((c) => c.prNumber)).toEqual([7]);
  });

  it('should fail when the manifest it posted is not bot-authored, whatever the token format', async () => {
    vi.stubEnv('GITHUB_TOKEN', '0123456789abcdef0123456789abcdef01234567');
    const seeded = createFakeForge({ actor: humanAuthor });
    mockForgeFor.mockReturnValue(seeded);

    await expect(runReleaseDraft(baseOptions)).rejects.toThrow(
      /manifest on issue #42 was posted by 'attacker', not a bot, so '--from-draft' would refuse it/,
    );
  });

  it('should NOT overwrite a human-labelled issue that lacks a manifest comment', async () => {
    const seeded = createFakeForge({
      openIssues: [{ number: 7, url: 'u', labels: [DRAFT_LABEL] }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft(baseOptions);

    expect(seeded.createdIssues).toHaveLength(1);
    expect(seeded.updatedIssues.map((u) => u.issueNumber)).not.toContain(7);
  });

  it('should NOT reuse an issue whose marker comment is not a valid manifest', async () => {
    const seeded = createFakeForge({
      openIssues: [{ number: 7, url: 'u', labels: [DRAFT_LABEL] }],
      comments: [{ id: 1, body: `${draftMarker}\nnot-a-real-manifest`, prNumber: 7 }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft(baseOptions);

    expect(seeded.createdIssues).toHaveLength(1);
    expect(seeded.updatedIssues.map((u) => u.issueNumber)).not.toContain(7);
  });

  it('should NOT reuse an issue whose only manifest comment is human-authored', async () => {
    const seeded = createFakeForge({
      openIssues: [{ number: 7, url: 'u', labels: [DRAFT_LABEL] }],
      comments: [{ id: 1, body: validManifestComment, prNumber: 7, user: humanAuthor }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft(baseOptions);

    expect(seeded.createdIssues).toHaveLength(1);
    expect(seeded.updatedIssues.map((u) => u.issueNumber)).not.toContain(7);
    expect(seeded.upsertedComments.map((c) => c.prNumber)).not.toContain(7);
  });

  it('should write nothing to GitHub on --dry-run, reporting the issue it would open', async () => {
    const { info } = await import('@releasekit/core');

    const result = await runReleaseDraft({ ...baseOptions, dryRun: true });

    expect(result?.versionOutput).toEqual(versionOutput);
    expect(forge.createdIssues).toHaveLength(0);
    expect(forge.updatedIssues).toHaveLength(0);
    expect(forge.upsertedComments).toHaveLength(0);
    expect(forge.createdComments).toHaveLength(0);
    expect(vi.mocked(info)).toHaveBeenCalledWith(
      'Dry run: would open a new release draft issue "Release draft: v1.2.0".',
    );
  });

  it('should leave the existing draft untouched on --dry-run, reporting that it would update it', async () => {
    const { info } = await import('@releasekit/core');
    const seeded = createFakeForge({
      openIssues: [{ number: 7, url: 'u', labels: [DRAFT_LABEL] }],
      comments: [{ id: 1, body: validManifestComment, prNumber: 7, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(seeded);

    await runReleaseDraft({ ...baseOptions, dryRun: true });

    expect(seeded.createdIssues).toHaveLength(0);
    expect(seeded.updatedIssues).toHaveLength(0);
    expect(seeded.upsertedComments).toHaveLength(0);
    expect(seeded.updatedComments).toHaveLength(0);
    expect(vi.mocked(info)).toHaveBeenCalledWith(
      expect.stringMatching(/^Dry run: would update release draft issue #7 /),
    );
  });

  it.each(['ghp_', 'github_pat_', 'gho_', 'ghu_'])(
    'should refuse a %s token before computing the release',
    async (prefix) => {
      vi.stubEnv('GITHUB_TOKEN', `${prefix}personal`);

      await expect(runReleaseDraft(baseOptions)).rejects.toThrow(/personal token/);
      expect(mockRunRelease).not.toHaveBeenCalled();
      expect(forge.createdIssues).toHaveLength(0);
    },
  );

  it('should create no issue when there are no releasable changes', async () => {
    mockRunRelease.mockResolvedValue(null);
    const result = await runReleaseDraft(baseOptions);
    expect(result).toBeNull();
    expect(forge.createdIssues).toHaveLength(0);
  });

  it('should throw a GitHub error naming the missing token', async () => {
    vi.stubEnv('GITHUB_TOKEN', '');
    await expect(runReleaseDraft(baseOptions)).rejects.toMatchObject({
      code: 'GITHUB_ERROR',
      message: expect.stringMatching(/GITHUB_TOKEN is not set, so a release draft cannot be created/),
    });
  });
});

describe('publishFromDraft', () => {
  let publishFromDraft: typeof import('../../src/draft/draft.js').publishFromDraft;

  beforeEach(async () => {
    vi.clearAllMocks();
    headSha = 'sha-draft';
    mockRunRelease.mockResolvedValue({ versionOutput, notesGenerated: true });
    const mod = await import('../../src/draft/draft.js');
    publishFromDraft = mod.publishFromDraft;
  });

  function forgeWithDraft(body: string, user: CommentAuthor = botAuthor): FakeForge {
    return createFakeForge({
      issues: { 9: { body, title: 'Release draft', labels: ['release:draft'], isPullRequest: false } },
      comments: [{ id: 1, body: serializeManifest(manifest, draftMarker), prNumber: 9, user }],
      openIssues: [{ number: 9, url: 'u', labels: ['release:draft'] }],
    });
  }

  it('should extract edited notes, publish with them, and close the issue', async () => {
    const { wrapNotesRegion } = await import('@releasekit/core');
    const body = `## Release Notes\n${wrapNotesRegion('- EDITED BY HUMAN', '@scope/core')}`;
    const forge = forgeWithDraft(body);
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(mockRunRelease).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false, editedNotes: { '@scope/core': '- EDITED BY HUMAN' } }),
    );
    expect(forge.updatedIssues).toContainEqual({ issueNumber: 9, changes: { state: 'closed' } });
  });

  it('should refuse a manifest comment the bot did not write, before computing the release', async () => {
    const forge = forgeWithDraft('## Release Notes', humanAuthor);
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(
      /posted by 'attacker', not by the bot account that opened #9.* Re-run 'releasekit release --draft' with/,
    );
    expect(mockRunRelease).not.toHaveBeenCalled();
    expect(forge.updatedIssues).toHaveLength(0);
  });

  it('should refuse a closed draft before checking HEAD or computing the release', async () => {
    headSha = 'sha-moved';
    const forge = createFakeForge({
      issues: {
        9: {
          body: '## Release Notes',
          title: 'Release draft',
          labels: ['release:draft'],
          isPullRequest: false,
          state: 'closed',
        },
      },
      comments: [{ id: 1, body: serializeManifest(manifest, draftMarker), prNumber: 9, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/Release draft #9 is closed\. Reopen it/);
    expect(mockRunRelease).not.toHaveBeenCalled();
    expect(forge.updatedIssues).toHaveLength(0);
    expect(forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER))).toEqual([]);
  });

  it.each<[string, FakeForgeSeed]>([
    [
      'a bot other than the one that opened the issue',
      {
        issues: { 9: { body: '', title: 'Release draft', labels: ['release:draft'], isPullRequest: false } },
        comments: [{ id: 1, body: validManifestComment, prNumber: 9, user: { login: 'echo-app[bot]', type: 'Bot' } }],
      },
    ],
    [
      'a bot, on an issue a human opened',
      {
        issues: {
          9: { body: '', title: 'mine', labels: ['release:draft'], isPullRequest: false, author: humanAuthor },
        },
        comments: [{ id: 1, body: validManifestComment, prNumber: 9, user: botAuthor }],
      },
    ],
  ])('should refuse a manifest posted by %s', async (_who, seed) => {
    const forge = createFakeForge(seed);
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/not by the bot account that opened #9/);
    expect(mockRunRelease).not.toHaveBeenCalled();
  });

  it("should refuse the standing PR's number without reporting on it: it is not a release draft", async () => {
    const forge = createFakeForge({
      issues: { 9: { body: '', title: 'chore: release', labels: [], isPullRequest: true } },
      comments: [{ id: 1, body: serializeManifest(manifest), prNumber: 9, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(
      "Refusing to publish from #9: it is not a release draft (it lacks the 'release:draft' label).",
    );
    expect(mockRunRelease).not.toHaveBeenCalled();
    expect(forge.updatedIssues).toHaveLength(0);
    expect(forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER))).toEqual([]);
  });

  it('should refuse an open issue without the draft label even when it carries a bot-written draft manifest', async () => {
    const forge = createFakeForge({
      issues: { 9: { body: '## Release Notes', title: 'Release draft', labels: [], isPullRequest: false } },
      comments: [{ id: 1, body: validManifestComment, prNumber: 9, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/it is not a release draft/);
    expect(mockRunRelease).not.toHaveBeenCalled();
    expect(forge.comments.filter((c) => c.body.startsWith(FAILURE_MARKER))).toEqual([]);
  });

  describe('refusal report', () => {
    function reportOn(forge: FakeForge): string | undefined {
      return forge.comments.find((c) => c.prNumber === 9 && c.body.startsWith(FAILURE_MARKER))?.body;
    }

    it('should post one on the draft with the draft remedy when the manifest is not the bot one', async () => {
      const forge = forgeWithDraft('## Release Notes', humanAuthor);
      mockForgeFor.mockReturnValue(forge);

      await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/not by the bot account that opened #9/);

      const body = reportOn(forge) ?? '';
      expect(body).toContain('## ❌ Release from #9 was refused');
      expect(body).toContain('Run `releasekit release --draft` to refresh the draft');
      expect(body).not.toContain('standing PR');
    });

    it('should list the reviewed release when HEAD has drifted', async () => {
      headSha = 'sha-moved';
      const forge = forgeWithDraft('## Release Notes');
      mockForgeFor.mockReturnValue(forge);

      await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/HEAD is sha-moved/);

      const body = reportOn(forge) ?? '';
      expect(body).toContain('## ❌ Release of v1.2.0 was refused');
      expect(body).toContain('**0/1 package(s) published.** The publish refused the reviewed draft');
      expect(body).toContain('HEAD is sha-moved');
    });

    it('should post one when the recomputed plan differs', async () => {
      mockRunRelease.mockReset();
      mockRunRelease.mockResolvedValueOnce({ versionOutput: { ...versionOutput, tags: ['v9.9.9'] } });
      const forge = forgeWithDraft('## Release Notes');
      mockForgeFor.mockReturnValue(forge);

      await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/differs from the reviewed draft/);

      expect(reportOn(forge)).toContain('differs from the reviewed draft #9');
    });

    it('should mark it resolved once a later dispatch publishes the draft', async () => {
      headSha = 'sha-moved';
      const forge = forgeWithDraft('## Release Notes');
      mockForgeFor.mockReturnValue(forge);
      await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/HEAD is sha-moved/);

      headSha = 'sha-draft';
      await publishFromDraft(9, baseOptions);

      expect(reportOn(forge)).toContain('## ✅ Release of v1.2.0 recovered');
    });

    it('should post none on --dry-run', async () => {
      headSha = 'sha-moved';
      const forge = forgeWithDraft('## Release Notes');
      mockForgeFor.mockReturnValue(forge);

      await expect(publishFromDraft(9, { ...baseOptions, dryRun: true })).rejects.toThrow(/HEAD is sha-moved/);

      expect(reportOn(forge)).toBeUndefined();
    });
  });

  it('should read a sync draft edit from the region keyed by the changelog', async () => {
    const { warn, wrapNotesRegion } = await import('@releasekit/core');
    const syncOutput: VersionOutput = {
      ...versionOutput,
      strategy: 'sync',
      changelogs: [
        {
          packageName: 'monorepo',
          version: '1.2.0',
          previousVersion: '1.1.0',
          revisionRange: 'v1.1.0..HEAD',
          repoUrl: null,
          entries: [],
        },
      ],
    };
    mockRunRelease.mockResolvedValue({ versionOutput: syncOutput, notesGenerated: true });
    const syncManifest = { ...manifest, versionOutput: syncOutput, releaseNotes: { monorepo: '- drafted' } };
    const forge = createFakeForge({
      issues: {
        9: {
          body: `## Release Notes\n${wrapNotesRegion('- EDITED SYNC NOTES', 'monorepo')}`,
          title: 'Release draft',
          labels: ['release:draft'],
          isPullRequest: false,
        },
      },
      comments: [{ id: 1, body: serializeManifest(syncManifest, draftMarker), prNumber: 9, user: botAuthor }],
      openIssues: [{ number: 9, url: 'u', labels: ['release:draft'] }],
    });
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(mockRunRelease).toHaveBeenCalledWith(
      expect.objectContaining({ editedNotes: { monorepo: '- EDITED SYNC NOTES' } }),
    );
    expect(vi.mocked(warn)).not.toHaveBeenCalledWith(expect.stringContaining('markers may have been removed'));
  });

  async function dispatchOversizedSyncDraft(editRegion: boolean): Promise<{ full: string; published: string }> {
    const { renderNotesRegion } = await import('../../src/standing-pr/notes-region.js');
    const full = `- ${'x'.repeat(9000)}`;
    const syncOutput: VersionOutput = {
      ...versionOutput,
      strategy: 'sync',
      changelogs: [
        {
          packageName: 'monorepo',
          version: '1.2.0',
          previousVersion: '1.1.0',
          revisionRange: 'v1.1.0..HEAD',
          repoUrl: null,
          entries: [],
        },
      ],
    };
    mockRunRelease.mockResolvedValue({ versionOutput: syncOutput, notesGenerated: true });
    const rendered = renderNotesRegion({ monorepo: full });
    const forge = createFakeForge({
      issues: {
        9: {
          body: editRegion ? rendered.replace('- x', '- EDITED x') : rendered,
          title: 'Release draft',
          labels: ['release:draft'],
          isPullRequest: false,
        },
      },
      comments: [
        {
          id: 1,
          body: serializeManifest(
            { ...manifest, versionOutput: syncOutput, releaseNotes: { monorepo: full } },
            draftMarker,
          ),
          prNumber: 9,
          user: botAuthor,
        },
      ],
      openIssues: [{ number: 9, url: 'u', labels: ['release:draft'] }],
    });
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    return { full, published: mockRunRelease.mock.calls.at(-1)?.[0].editedNotes.monorepo };
  }

  it('should publish the full drafted notes when a truncated region is untouched', async () => {
    const { full, published } = await dispatchOversizedSyncDraft(false);

    expect(published).toBe(full);
  });

  it('should publish the edit when a truncated region was changed', async () => {
    const { full, published } = await dispatchOversizedSyncDraft(true);

    expect(published).not.toBe(full);
    expect(published.startsWith('- EDITED x')).toBe(true);
  });

  it('should refuse to publish when HEAD has drifted from the draft baseSha', async () => {
    headSha = 'sha-moved';
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/HEAD is sha-moved/);
    expect(mockRunRelease).not.toHaveBeenCalled();
  });

  it('should refuse when the recomputed plan differs from the reviewed draft', async () => {
    // Preview (first runRelease call) recomputes a different plan than the manifest stored.
    mockRunRelease.mockReset();
    mockRunRelease.mockResolvedValueOnce({
      versionOutput: {
        ...versionOutput,
        updates: [{ packageName: '@scope/core', newVersion: '2.0.0', filePath: 'p' }],
      },
    });
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/differs from the reviewed draft/);
    // Only the preview ran - no real publish.
    expect(mockRunRelease).toHaveBeenCalledTimes(1);
    expect(forge.updatedIssues).not.toContainEqual({ issueNumber: 9, changes: { state: 'closed' } });
  });

  it('should accept a draft written before updates listed their files', async () => {
    mockRunRelease.mockReset();
    mockRunRelease
      .mockResolvedValueOnce({
        versionOutput: { ...versionOutput, updates: versionOutput.updates.map((u) => ({ ...u, files: [u.filePath] })) },
      })
      .mockResolvedValue({ versionOutput, notesGenerated: true });
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(mockRunRelease).toHaveBeenCalledTimes(2);
  });

  it('should accept a draft written before changelogs recorded their tag', async () => {
    mockRunRelease.mockReset();
    mockRunRelease
      .mockResolvedValueOnce({
        versionOutput: { ...versionOutput, changelogs: versionOutput.changelogs.map((c) => ({ ...c, tag: 'v1.2.0' })) },
      })
      .mockResolvedValue({ versionOutput, notesGenerated: true });
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(mockRunRelease).toHaveBeenCalledTimes(2);
  });

  it('should refuse when only tags/commit-message drift even though name@version matches', async () => {
    // Same name@version as the manifest, but different tags & commit message - only the full-plan fingerprint
    // catches it.
    mockRunRelease.mockReset();
    mockRunRelease.mockResolvedValueOnce({
      versionOutput: { ...versionOutput, tags: ['v9.9.9'], commitMessage: 'chore: a different release' },
    });
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/differs from the reviewed draft/);
    expect(mockRunRelease).toHaveBeenCalledTimes(1);
    expect(forge.updatedIssues).not.toContainEqual({ issueNumber: 9, changes: { state: 'closed' } });
  });

  it('should respect --dry-run: validate without publishing or closing', async () => {
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, { ...baseOptions, dryRun: true });

    expect(mockRunRelease).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
    expect(forge.updatedIssues).not.toContainEqual({ issueNumber: 9, changes: { state: 'closed' } });
  });

  it('should not close the issue on a --skip-publish run', async () => {
    const forge = forgeWithDraft('## Release Notes');
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, { ...baseOptions, skipPublish: true });

    expect(forge.updatedIssues).not.toContainEqual({ issueNumber: 9, changes: { state: 'closed' } });
  });

  it('should fall back to drafted notes and warn when an editable region was removed', async () => {
    const { warn } = await import('@releasekit/core');
    const draftWithNotes = { ...manifest, releaseNotes: { '@scope/core': '- reviewed in the draft' } };
    const forge = createFakeForge({
      issues: { 9: { body: 'no markers here', title: 't', labels: ['release:draft'], isPullRequest: false } },
      comments: [{ id: 1, body: serializeManifest(draftWithNotes, draftMarker), prNumber: 9, user: botAuthor }],
      openIssues: [{ number: 9, url: 'u', labels: ['release:draft'] }],
    });
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('markers may have been removed'));
    expect(mockRunRelease).toHaveBeenCalledWith(
      expect.objectContaining({ editedNotes: { '@scope/core': '- reviewed in the draft' } }),
    );
  });

  it('should refuse an unreadable draft manifest with the draft remedy', async () => {
    const forge = createFakeForge({
      issues: { 9: { body: 'x', title: 't', labels: ['release:draft'], isPullRequest: false } },
      comments: [{ id: 1, body: `${draftMarker}\nnot-a-real-manifest`, prNumber: 9, user: botAuthor }],
    });
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(
      /Release manifest on draft #9 is invalid or incompatible\. Re-run 'releasekit release --draft'/,
    );
  });

  it('should publish the drafted notes, not the rest of the body, when a region lost its end marker', async () => {
    const { warn } = await import('@releasekit/core');
    const { renderNotesRegion } = await import('../../src/standing-pr/notes-region.js');
    const twoPackages: VersionOutput = {
      ...versionOutput,
      changelogs: ['@scope/a', '@scope/b'].map((packageName) => ({
        packageName,
        version: '1.2.0',
        previousVersion: '1.1.0',
        revisionRange: 'v1.1.0..HEAD',
        repoUrl: null,
        entries: [],
      })),
    };
    mockRunRelease.mockResolvedValue({ versionOutput: twoPackages, notesGenerated: true });
    const drafted = { ...manifest, versionOutput: twoPackages, releaseNotes: { '@scope/a': '- drafted A' } };
    const body = renderNotesRegion({ '@scope/a': '- EDIT A', '@scope/b': '- EDIT B' }).replace(
      '<!-- releasekit-notes-end:@scope/a -->',
      '',
    );
    const forge = createFakeForge({
      issues: { 9: { body, title: 't', labels: ['release:draft'], isPullRequest: false } },
      comments: [{ id: 1, body: serializeManifest(drafted, draftMarker), prNumber: 9, user: botAuthor }],
      openIssues: [{ number: 9, url: 'u', labels: ['release:draft'] }],
    });
    mockForgeFor.mockReturnValue(forge);

    await publishFromDraft(9, baseOptions);

    expect(mockRunRelease).toHaveBeenCalledWith(
      expect.objectContaining({ editedNotes: { '@scope/a': '- drafted A', '@scope/b': '- EDIT B' } }),
    );
    expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('`@scope/a` is missing its end marker'));
    expect(vi.mocked(warn)).not.toHaveBeenCalledWith(expect.stringContaining('Could not read'));
  });

  it('should throw when the issue has no manifest comment', async () => {
    const forge = createFakeForge({
      issues: { 9: { body: 'x', title: 't', labels: ['release:draft'], isPullRequest: false } },
    });
    mockForgeFor.mockReturnValue(forge);

    await expect(publishFromDraft(9, baseOptions)).rejects.toThrow(/No release-draft manifest/);
  });
});
