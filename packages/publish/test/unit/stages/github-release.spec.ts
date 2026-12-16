import * as fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultConfig } from '../../../src/config.js';
import { runGithubReleaseStage } from '../../../src/stages/github-release.js';
import type { PipelineContext } from '../../../src/types.js';

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, readFileSync: vi.fn() };
});

vi.mock('../../../src/utils/exec.js', () => ({
  execCommand: vi
    .fn()
    .mockResolvedValue({ stdout: 'https://github.com/owner/repo/releases/tag/v1.0.0', stderr: '', exitCode: 0 }),
  execCommandSafe: vi.fn().mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 }),
}));

function createContext(overrides?: Partial<PipelineContext>): PipelineContext {
  return {
    input: { dryRun: false, updates: [], changelogs: [], tags: ['v1.0.0'] },
    config: getDefaultConfig(),
    cliOptions: {
      registry: 'all',
      npmAuth: 'auto',
      dryRun: false,
      skipGit: false,
      skipPublish: false,
      skipGithubRelease: false,
      skipVerification: false,

      json: false,
      verbose: false,
    },
    cwd: '/test',
    packageManager: 'pnpm',
    output: {
      dryRun: false,
      git: { committed: true, tags: ['v1.0.0'], pushed: true },
      npm: [],
      cargo: [],
      verification: [],
      githubReleases: [],
    },
    ...overrides,
  };
}

/** Each call's notes file content, read while the call runs: the stage removes the file afterwards. */
const notesFiles = new Map<string[], string>();

describe('github-release stage', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    notesFiles.clear();
    const { execCommand, execCommandSafe } = await import('../../../src/utils/exec.js');
    const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(execCommand).mockImplementation(async (_command, args) => {
      const notesIndex = args.indexOf('--notes-file');
      if (notesIndex !== -1) {
        notesFiles.set(args, readFileSync(args[notesIndex + 1] as string, 'utf-8'));
      }
      return { stdout: 'https://github.com/owner/repo/releases/tag/v1.0.0', stderr: '', exitCode: 0 };
    });
    // Default: release does not exist (gh release view returns non-zero)
    vi.mocked(execCommandSafe).mockResolvedValue({ stdout: '', stderr: 'not found', exitCode: 1 });
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error('ENOENT');
    });
  });

  it('should not create a Release for baseline tags even when they appear in output.git.tags', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['v1.0.0'], baselineTags: ['release/v1.0.0'] },
      output: {
        dryRun: false,
        // Both tags landed in output.git.tags via the pipeline's pre-populate path.
        git: { committed: true, tags: ['v1.0.0', 'release/v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
        publishSucceeded: true,
      },
    });

    await runGithubReleaseStage(ctx);

    expect(execCommand).toHaveBeenCalledTimes(1);
    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining(['release', 'create', 'v1.0.0']));
    expect(args).not.toEqual(expect.arrayContaining(['release/v1.0.0']));
  });

  it('should fall back to --generate-notes when notes is auto and no files/changelogs exist', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext();

    await runGithubReleaseStage(ctx);

    expect(execCommand).toHaveBeenCalledTimes(1);
    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining(['release', 'create', 'v1.0.0']));
    expect(args).toContain('--draft');
    expect(args).toContain('--generate-notes');

    expect(ctx.output.githubReleases).toHaveLength(1);
    expect(ctx.output.githubReleases[0]?.success).toBe(true);
    expect(ctx.output.githubReleases[0]?.draft).toBe(true);
  });

  it('should use in-memory per-package notes when notes is auto', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['@my/pkg@v1.0.0'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['@my/pkg@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@my/pkg': '## 1.0.0\n\n- Enhanced notes from pipeline' },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(notesFiles.get(args)).toBe('## 1.0.0\n\n- Enhanced notes from pipeline');
    expect(args).not.toContain('--generate-notes');
  });

  it('should not false-match notes when package name is a prefix of another', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['@scope/pkg-extra@v1.0.0'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['@scope/pkg-extra@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@scope/pkg': 'Wrong package notes' },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).not.toContain('Wrong package notes');
    expect(args).toContain('--generate-notes');
  });

  it('should not false-match changelogs when package name is a prefix of another', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: {
        dryRun: false,
        updates: [],
        changelogs: [
          {
            packageName: 'pkg-a',
            version: '1.0.0',
            previousVersion: '0.9.0',
            revisionRange: 'v0.9.0..HEAD',
            repoUrl: null,
            entries: [{ type: 'feat', description: 'wrong match' }],
          },
        ],
        tags: ['pkg-ab@v1.0.0'],
      },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-ab@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--generate-notes');
    expect(args).not.toContain('--notes-file');
  });

  it('should lead a changelog body with Breaking and end it with dependency bumps', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.body = 'changelog';

    const ctx = createContext({
      config,
      input: {
        dryRun: false,
        updates: [],
        changelogs: [
          {
            packageName: 'pkg-a',
            version: '1.0.0',
            previousVersion: '0.9.0',
            revisionRange: 'v0.9.0..HEAD',
            repoUrl: null,
            entries: [
              { type: 'changed', description: 'Bump lodash', scope: 'deps' },
              { type: 'fixed', description: 'Patch serializer' },
              { type: 'fixed', description: 'Reject the old preset', scope: 'config', breaking: true },
            ],
          },
        ],
        tags: ['pkg-a@v1.0.0'],
      },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-a@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(notesFiles.get(args)).toBe(
      '### Breaking\n\n- **config**: Reject the old preset\n\n### Fixed\n\n- Patch serializer\n\n### Dependencies & version bumps\n\n- **deps**: Bump lodash',
    );
  });

  it('should match sanitized tag format (scope-pkg-vX.Y.Z) to scoped package name', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: {
        dryRun: false,
        updates: [],
        changelogs: [
          {
            packageName: '@releasekit/version',
            version: '0.4.1',
            previousVersion: '0.4.0',
            revisionRange: 'releasekit-version-v0.4.0..HEAD',
            repoUrl: null,
            entries: [{ type: 'fix', description: 'create per-package tags' }],
          },
        ],
        tags: ['releasekit-version-v0.4.1'],
      },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['releasekit-version-v0.4.1'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--title');
    expect(args[args.indexOf('--title') + 1]).toBe('@releasekit/version: v0.4.1');
  });

  it("should title a release by its package when the tag drops the package's scope", async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: {
        dryRun: false,
        updates: [{ packageName: '@scope/pkg', newVersion: '1.2.4', filePath: '/pkg/package.json', tag: 'pkg-v1.2.4' }],
        changelogs: [],
        tags: ['pkg-v1.2.4'],
      },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-v1.2.4'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('--title') + 1]).toBe('@scope/pkg: v1.2.4');
  });

  it("should title and fill a release by its package when no update carries a tag that drops the package's scope", async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: {
        dryRun: false,
        updates: [{ packageName: '@scope/pkg', newVersion: '1.2.4', filePath: '/package.json' }],
        changelogs: [],
        tags: ['pkg-v1.2.4'],
      },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-v1.2.4'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@scope/pkg': 'Notes for pkg', '@scope/other': 'Notes for other' },
    });
    ctx.config.tagTemplate = `\${unscopedPackageName}-v\${version}`;

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('--title') + 1]).toBe('@scope/pkg: v1.2.4');
    expect(notesFiles.get(args)).toBe('Notes for pkg');
  });

  it("should prefer a package's full name over another's unscoped name when both match a tag", async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['pkg@1.0.0'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg@1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@scope/pkg': 'Notes for the npm package', pkg: 'Notes for the crate' },
    });
    ctx.config.tagTemplate = `\${unscopedPackageName}@\${version}`;

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('--title') + 1]).toBe('pkg: 1.0.0');
    expect(notesFiles.get(args)).toBe('Notes for the crate');
  });

  it('should match sanitized tag to release notes keyed by scoped package name', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['releasekit-version-v0.4.1'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['releasekit-version-v0.4.1'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@releasekit/version': 'LLM-enhanced release notes' },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(notesFiles.get(args)).toBe('LLM-enhanced release notes');
    expect(args).not.toContain('--generate-notes');
    // Title should be resolved via the releaseNotes keys even though changelogs is empty
    expect(args[args.indexOf('--title') + 1]).toBe('@releasekit/version: v0.4.1');
  });

  it('should match a sanitized "name@vX.Y.Z" tag to release notes keyed by scoped package name', async () => {
    // tagTemplate "${packageName}@v${version}" sanitizes a scoped name into the tag.
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['wdio-tauri-plugin@v1.1.0'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['wdio-tauri-plugin@v1.1.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
      releaseNotes: { '@wdio/tauri-plugin': 'LLM-enhanced release notes' },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(notesFiles.get(args)).toBe('LLM-enhanced release notes');
    expect(args).not.toContain('--generate-notes');
    expect(args[args.indexOf('--title') + 1]).toBe('@wdio/tauri-plugin: v1.1.0');
  });

  it('should always use --generate-notes when body is generated', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.body = 'generated';

    const ctx = createContext({ config });
    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--generate-notes');
    expect(args).not.toContain('--notes-file');
  });

  it('should pass no notes flags when body is none', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.body = 'none';

    const ctx = createContext({ config });
    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).not.toContain('--generate-notes');
    expect(args).not.toContain('--notes-file');
  });

  it('should create per-package releases by default', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');

    const ctx = createContext({
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-a@v1.0.0', 'pkg-b@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(ctx.output.githubReleases).toHaveLength(2);
  });

  it('should create single release when perPackage is false', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.perPackage = false;

    const ctx = createContext({
      config,
      output: {
        dryRun: false,
        git: { committed: true, tags: ['pkg-a@v1.0.0', 'pkg-b@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(ctx.output.githubReleases).toHaveLength(1);
  });

  it('should add --prerelease for pre-release versions', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      output: {
        dryRun: false,
        git: { committed: true, tags: ['v1.0.0-next.1'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--prerelease');
  });

  it('should skip when disabled in config', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.enabled = false;
    const ctx = createContext({ config });

    await runGithubReleaseStage(ctx);

    expect(execCommand).not.toHaveBeenCalled();
  });

  it('should skip when no tags available', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: [] },
      output: {
        dryRun: false,
        git: { committed: true, tags: [], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    expect(execCommand).not.toHaveBeenCalled();
  });

  it('should use version-only title for version-only tags', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      output: {
        dryRun: false,
        git: { committed: true, tags: ['v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    const titleIndex = args.indexOf('--title');
    expect(args[titleIndex + 1]).toBe('v1.0.0');
  });

  it('should include package name in title for package-specific tags', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      output: {
        dryRun: false,
        git: { committed: true, tags: ['@releasekit/release@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    const titleIndex = args.indexOf('--title');
    expect(args[titleIndex + 1]).toBe('@releasekit/release: v1.0.0');
  });

  it('should apply a custom titleTemplate', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const config = getDefaultConfig();
    config.githubRelease.titleTemplate = '${packageName} @ ${version}';

    const ctx = createContext({
      config,
      output: {
        dryRun: false,
        git: { committed: true, tags: ['@releasekit/release@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('--title') + 1]).toBe('@releasekit/release @ v1.0.0');
  });

  it('should include package name in title for non-scoped package tags', async () => {
    const { execCommand } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      output: {
        dryRun: false,
        git: { committed: true, tags: ['my-package@v1.0.0'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
    const titleIndex = args.indexOf('--title');
    expect(args[titleIndex + 1]).toBe('my-package: v1.0.0');
  });

  it('should reject a tag beginning with a dash instead of passing it to gh', async () => {
    const { execCommand, execCommandSafe } = await import('../../../src/utils/exec.js');
    const ctx = createContext({
      input: { dryRun: false, updates: [], changelogs: [], tags: ['--repo=evil'] },
      output: {
        dryRun: false,
        git: { committed: true, tags: ['--repo=evil'], pushed: true },
        npm: [],
        cargo: [],
        verification: [],
        githubReleases: [],
      },
    });

    await runGithubReleaseStage(ctx);

    // The `-`-prefixed tag never reaches either gh invocation.
    expect(execCommand).not.toHaveBeenCalled();
    expect(execCommandSafe).not.toHaveBeenCalled();
    expect(ctx.output.githubReleases).toHaveLength(1);
    expect(ctx.output.githubReleases[0]?.success).toBe(false);
    expect(ctx.output.githubReleases[0]?.reason).toMatch(/looks like an option/);
  });

  describe('githubRelease.skipPackages config', () => {
    it('should skip GitHub release creation for packages listed in skipPackages', async () => {
      const { execCommand } = await import('../../../src/utils/exec.js');
      const config = getDefaultConfig();
      config.githubRelease.skipPackages = ['pkg-internal'];

      const ctx = createContext({
        config,
        input: {
          dryRun: false,
          updates: [{ packageName: 'pkg-internal', newVersion: '1.0.0', filePath: '/pkg/package.json' }],
          changelogs: [],
          tags: ['pkg-internal@v1.0.0'],
        },
        output: {
          dryRun: false,
          git: { committed: true, tags: ['pkg-internal@v1.0.0'], pushed: true },
          npm: [],
          cargo: [],
          verification: [],
          githubReleases: [],
        },
      });

      await runGithubReleaseStage(ctx);

      expect(execCommand).not.toHaveBeenCalled();
      expect(ctx.output.githubReleases).toHaveLength(0);
    });

    it('should create GitHub release for packages not listed in skipPackages', async () => {
      const { execCommand } = await import('../../../src/utils/exec.js');
      const config = getDefaultConfig();
      config.githubRelease.skipPackages = ['pkg-internal'];

      const ctx = createContext({
        config,
        input: {
          dryRun: false,
          updates: [{ packageName: 'pkg-public', newVersion: '1.0.0', filePath: '/pkg/package.json' }],
          changelogs: [],
          tags: ['pkg-public@v1.0.0'],
        },
        output: {
          dryRun: false,
          git: { committed: true, tags: ['pkg-public@v1.0.0'], pushed: true },
          npm: [],
          cargo: [],
          verification: [],
          githubReleases: [],
        },
      });

      await runGithubReleaseStage(ctx);

      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(ctx.output.githubReleases).toHaveLength(1);
      expect(ctx.output.githubReleases[0]?.success).toBe(true);
    });

    it('should skip only the listed packages in a multi-package release', async () => {
      const { execCommand } = await import('../../../src/utils/exec.js');
      const config = getDefaultConfig();
      config.githubRelease.skipPackages = ['pkg-internal'];

      const ctx = createContext({
        config,
        input: {
          dryRun: false,
          updates: [
            { packageName: 'pkg-internal', newVersion: '1.0.0', filePath: '/internal/package.json' },
            { packageName: 'pkg-public', newVersion: '1.0.0', filePath: '/public/package.json' },
          ],
          changelogs: [],
          tags: ['pkg-internal@v1.0.0', 'pkg-public@v1.0.0'],
        },
        output: {
          dryRun: false,
          git: { committed: true, tags: ['pkg-internal@v1.0.0', 'pkg-public@v1.0.0'], pushed: true },
          npm: [],
          cargo: [],
          verification: [],
          githubReleases: [],
        },
      });

      await runGithubReleaseStage(ctx);

      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(ctx.output.githubReleases).toHaveLength(1);
      const args = vi.mocked(execCommand).mock.calls[0]?.[1] as string[];
      expect(args).toEqual(expect.arrayContaining(['release', 'create', 'pkg-public@v1.0.0']));
    });

    function ownerlessRelease(tag: string, tagTemplate: string, skipPackages: string[]): PipelineContext {
      const config = getDefaultConfig();
      config.githubRelease.skipPackages = skipPackages;
      config.tagTemplate = tagTemplate;
      return createContext({
        config,
        input: {
          dryRun: false,
          updates: [{ packageName: '@scope/pkg', newVersion: '1.2.4', filePath: '/package.json' }],
          changelogs: [],
          tags: [tag],
        },
        output: {
          dryRun: false,
          git: { committed: true, tags: [tag], pushed: true },
          npm: [],
          cargo: [],
          verification: [],
          githubReleases: [],
        },
      });
    }

    it.each([
      ['pkg-v1.2.4', `\${unscopedPackageName}-v\${version}`, '@scope/pkg'],
      ['pkg@1.2.4', `\${unscopedPackageName}@\${version}`, '@scope/pkg'],
      ['@scope/pkg-v1.2.4', `\${fullPackageName}-v\${version}`, '@scope/pkg'],
      ['pkg-v1.2.4', `\${unscopedPackageName}-v\${version}`, 'scope-pkg'],
      ['@scope/pkg@1.2.4', `\${fullPackageName}@\${version}`, 'scope-pkg'],
    ])(
      'should skip the tag %s from %s, which no update carries, when %s is listed',
      async (tag, tagTemplate, listed) => {
        const { execCommand } = await import('../../../src/utils/exec.js');
        const ctx = ownerlessRelease(tag, tagTemplate, [listed]);

        await runGithubReleaseStage(ctx);

        expect(execCommand).not.toHaveBeenCalled();
        expect(ctx.output.githubReleases).toHaveLength(0);
      },
    );

    it("should not skip a tag that only starts with a listed package's unscoped name when tagTemplate doesn't use it", async () => {
      const { execCommand } = await import('../../../src/utils/exec.js');
      const ctx = ownerlessRelease('pkg-v1.2.4', `pkg-v\${version}`, ['@scope/pkg']);

      await runGithubReleaseStage(ctx);

      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(ctx.output.githubReleases[0]?.success).toBe(true);
    });
  });

  describe('GitHub release pre-existence check', () => {
    it('should skip release creation when release already exists', async () => {
      const { execCommand, execCommandSafe } = await import('../../../src/utils/exec.js');
      const ctx = createContext();

      // gh release view returns 0 (release exists)
      vi.mocked(execCommandSafe).mockResolvedValue({ stdout: 'v1.0.0 release', stderr: '', exitCode: 0 });

      await runGithubReleaseStage(ctx);

      expect(execCommand).not.toHaveBeenCalled();
      expect(ctx.output.githubReleases).toHaveLength(1);
      expect(ctx.output.githubReleases[0]?.success).toBe(true);
    });

    it('should create release when it does not exist', async () => {
      const { execCommand, execCommandSafe } = await import('../../../src/utils/exec.js');
      const ctx = createContext();

      vi.mocked(execCommandSafe).mockResolvedValue({ stdout: '', stderr: 'release not found', exitCode: 1 });

      await runGithubReleaseStage(ctx);

      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(ctx.output.githubReleases[0]?.success).toBe(true);
    });
  });
});
