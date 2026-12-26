import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { VersionOutput, VersionPackageChangelog, VersionPackageUpdate } from '@releasekit/core';
import { createFakeGit, type FakeGit } from '@releasekit/git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultConfig, loadConfig } from '../../src/config.js';
import { runPipeline } from '../../src/pipeline/index.js';
import type { PublishCliOptions } from '../../src/types.js';
import { execCommand, execCommandSafe } from '../../src/utils/exec.js';

vi.mock('../../src/utils/exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/exec.js')>()),
  execCommand: vi.fn(),
  execCommandSafe: vi.fn(),
}));

vi.mock('../../src/utils/auth.js', () => ({
  detectNpmAuth: () => 'token',
  hasCargoAuth: () => true,
  hasPubTokenAuth: () => false,
  detectGitPushMethod: async () => 'https',
}));

const { warnMock } = vi.hoisted(() => ({ warnMock: vi.fn() }));
vi.mock('@releasekit/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/core')>()),
  warn: warnMock,
}));

let fakeGit: FakeGit;
vi.mock('@releasekit/git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/git')>()),
  createGitCli: () => fakeGit,
}));

// Publish after a standing-PR merge: the release commit is already on the remote.
const options: PublishCliOptions = {
  registry: 'all',
  npmAuth: 'auto',
  dryRun: false,
  skipGit: false,
  skipGitCommit: true,
  skipPublish: false,
  skipGithubRelease: false,
  skipVerification: true,
  json: false,
  verbose: false,
};

const GENERATED = '--generate-notes';

const originalCwd = process.cwd();
let workspace: string;

function writePackage(name: string): string {
  const filePath = `packages/${name.replace(/^@[^/]+\//, '')}/package.json`;
  fs.mkdirSync(path.dirname(path.join(workspace, filePath)), { recursive: true });
  fs.writeFileSync(path.join(workspace, filePath), JSON.stringify({ name, version: '1.2.2' }));
  return filePath;
}

function update(packageName: string, tag?: string): VersionPackageUpdate {
  return { packageName, newVersion: '1.2.3', filePath: writePackage(packageName), ...(tag ? { tag } : {}) };
}

function changelog(packageName: string, description: string): VersionPackageChangelog {
  return {
    packageName,
    version: '1.2.3',
    previousVersion: '1.2.2',
    revisionRange: 'HEAD~1..HEAD',
    repoUrl: null,
    entries: [{ type: 'fixed', description }],
  };
}

function syncInput(tag: string): VersionOutput {
  return {
    dryRun: false,
    strategy: 'sync',
    updates: [update('pkg-a'), update('pkg-b')],
    changelogs: [changelog('monorepo', 'Fix the sync release')],
    tags: [tag],
  };
}

function perPackageInput(tags: Record<string, string>): VersionOutput {
  const names = Object.keys(tags);
  return {
    dryRun: false,
    strategy: 'async',
    updates: names.map((name) => update(name, tags[name])),
    changelogs: names.map((name) => changelog(name, `Fix ${name}`)),
    tags: Object.values(tags),
  };
}

/** Records each changelog's tag as the version step does: its package's own, else the sync release's. */
function recordChangelogTags(input: VersionOutput): VersionOutput {
  return {
    ...input,
    changelogs: input.changelogs.map((c) => ({
      ...c,
      tag: input.updates.find((u) => u.packageName === c.packageName)?.tag ?? input.tags[0],
    })),
  };
}

/** Each `gh` call's notes file content, read while the call runs: the stage removes the file afterwards. */
const notesFiles = new Map<string[], string>();

async function recordNotesFile(_command: string, args: string[]) {
  const notesIndex = args.indexOf('--notes-file');
  if (notesIndex !== -1) {
    notesFiles.set(args, fs.readFileSync(args[notesIndex + 1] as string, 'utf-8'));
  }
  return { stdout: '', stderr: '', exitCode: 0 };
}

function releaseCreateCalls(): string[][] {
  return vi
    .mocked(execCommand)
    .mock.calls.filter(([command, args]) => command === 'gh' && args[1] === 'create')
    .map(([, args]) => args);
}

/** Each created release's notes file body, or `--generate-notes` when GitHub writes it. */
function releaseBodies(): Record<string, string | undefined> {
  const bodies: Record<string, string | undefined> = {};
  for (const args of releaseCreateCalls()) {
    bodies[args[2] as string] = notesFiles.get(args) ?? args.find((arg) => arg === GENERATED);
  }
  return bodies;
}

function releaseTitles(): Record<string, string | undefined> {
  const titles: Record<string, string | undefined> = {};
  for (const args of releaseCreateCalls()) {
    titles[args[2] as string] = args[args.indexOf('--title') + 1];
  }
  return titles;
}

function warningsNaming(tag: string): string[] {
  return warnMock.mock.calls.map(([message]) => String(message)).filter((message) => message.includes(tag));
}

describe('GitHub release bodies in the publish pipeline', () => {
  beforeEach(() => {
    vi.stubEnv('GITHUB_REPOSITORY', undefined);
    vi.clearAllMocks();
    notesFiles.clear();
    vi.mocked(execCommand).mockImplementation(recordNotesFile);
    // Nothing is published yet, and no GitHub release exists.
    vi.mocked(execCommandSafe).mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status: 404 } as Response));
    fakeGit = createFakeGit({ currentBranch: 'main' });
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'releasekit-github-release-'));
    process.chdir(workspace);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it.each(['release-1.2.3', 'app-v1.2.3', '1.2.3', 'v1.2.3'])(
    'should give a sync release tagged %s the sole release notes',
    async (tag) => {
      await runPipeline(syncInput(tag), getDefaultConfig(), { ...options, releaseNotes: { monorepo: 'X' } });

      expect(releaseBodies()).toEqual({ [tag]: 'X' });
      expect(warnMock).not.toHaveBeenCalled();
    },
  );

  it.each(['release-1.2.3', 'app-v1.2.3'])('should give a sync release tagged %s the sole changelog', async (tag) => {
    const config = getDefaultConfig();
    config.githubRelease.body = 'changelog';

    await runPipeline(syncInput(tag), config, options);

    expect(releaseBodies()).toEqual({ [tag]: '### Fixed\n\n- Fix the sync release' });
  });

  it('should give a v-tagged release the sole release notes when the input predates strategy', async () => {
    const { strategy: _, ...input } = syncInput('v1.2.3');

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { monorepo: 'X' } });

    expect(releaseBodies()).toEqual({ 'v1.2.3': 'X' });
  });

  it.each(['release-1.2.3', 'app-v1.2.3'])(
    'should give a sync release tagged %s the sole release notes when the input predates strategy',
    async (tag) => {
      const { strategy: _, ...input } = syncInput(tag);

      await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { monorepo: 'X' } });

      expect(releaseBodies()).toEqual({ [tag]: 'X' });
    },
  );

  it('should give a tag shared by several packages the sole release notes', async () => {
    const input: VersionOutput = {
      dryRun: false,
      strategy: 'async',
      updates: [update('pkg-a', 'release-1.2.3'), update('pkg-b', 'release-1.2.3')],
      changelogs: [],
      tags: ['release-1.2.3'],
    };

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { monorepo: 'X' } });

    expect(releaseBodies()).toEqual({ 'release-1.2.3': 'X' });
  });

  it("should not give a shared tag the sole release notes when they're another tag's package's", async () => {
    const input: VersionOutput = {
      dryRun: false,
      strategy: 'async',
      updates: [
        update('pkg-a', 'release-1.2.3'),
        update('pkg-b', 'release-1.2.3'),
        { ...update('pkg-c', 'release-2.0.0'), newVersion: '2.0.0' },
      ],
      changelogs: [],
      tags: ['release-1.2.3', 'release-2.0.0'],
    };

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { 'pkg-c': 'C' } });

    expect(releaseBodies()).toEqual({ 'release-1.2.3': GENERATED, 'release-2.0.0': 'C' });
  });

  it("should not give a package's tag the sole release notes when they're keyed under a package not releasing", async () => {
    const input = perPackageInput({ 'pkg-a': 'pkg-a-v1.2.3' });

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { 'pkg-b': 'B' } });

    expect(releaseBodies()).toEqual({ 'pkg-a-v1.2.3': '### Fixed\n\n- Fix pkg-a' });
  });

  it("should not give a package's notes to a longer-named package with empty notes", async () => {
    const input = perPackageInput({ pkg: 'pkg-v1.2.3', 'pkg-2': 'pkg-2-v1.2.3' });

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { pkg: 'P', 'pkg-2': '' } });

    expect(releaseBodies()).toEqual({ 'pkg-v1.2.3': 'P', 'pkg-2-v1.2.3': '### Fixed\n\n- Fix pkg-2' });
  });

  it("should match per-package tags from a custom template to each package's own notes", async () => {
    const input = perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' });

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { 'pkg-a': 'A', 'pkg-b': 'B' } });

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': 'A', 'pkg-b/1.2.3': 'B' });
    expect(warnMock).not.toHaveBeenCalled();
  });

  it.each([
    ['after a standing-PR merge', true],
    ['when publish creates the release commit', false],
  ])('should attempt each per-package GitHub release once %s', async (_, skipGitCommit) => {
    const input = {
      ...perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }),
      commitMessage: 'chore: release',
    };

    const result = await runPipeline(input, getDefaultConfig(), { ...options, skipGitCommit });

    const created = vi
      .mocked(execCommand)
      .mock.calls.filter(([command, args]) => command === 'gh' && args[1] === 'create')
      .map(([, args]) => args[2]);
    expect(created).toEqual(['pkg-a/1.2.3', 'pkg-b/1.2.3']);
    expect(result.githubReleases.map((release) => release.tag)).toEqual(['pkg-a/1.2.3', 'pkg-b/1.2.3']);
  });

  it("should match per-package tags from a custom template to each package's own changelog", async () => {
    const config = getDefaultConfig();
    config.githubRelease.body = 'changelog';

    await runPipeline(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }), config, options);

    expect(releaseBodies()).toEqual({
      'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a',
      'pkg-b/1.2.3': '### Fixed\n\n- Fix pkg-b',
    });
  });

  it("should match scoped name@v tags to each package's own notes", async () => {
    const input = perPackageInput({ '@scope/pkg-a': '@scope/pkg-a@v1.2.3', '@scope/pkg-b': '@scope/pkg-b@v1.2.3' });

    await runPipeline(input, getDefaultConfig(), {
      ...options,
      releaseNotes: { '@scope/pkg-a': 'A', '@scope/pkg-b': 'B' },
    });

    expect(releaseBodies()).toEqual({ '@scope/pkg-a@v1.2.3': 'A', '@scope/pkg-b@v1.2.3': 'B' });
  });

  it("should not give a package's notes to another package's version-only tag", async () => {
    const input: VersionOutput = {
      dryRun: false,
      strategy: 'async',
      updates: [update('pkg-a', 'v1.2.3'), { ...update('pkg-b', 'v2.0.0'), newVersion: '2.0.0' }],
      changelogs: [],
      tags: ['v1.2.3', 'v2.0.0'],
    };

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { 'pkg-a': 'A' } });

    expect(releaseBodies()).toEqual({ 'v1.2.3': 'A', 'v2.0.0': GENERATED });
  });

  it('should warn naming only the tag no notes match when body is releaseNotes', async () => {
    const config = getDefaultConfig();
    config.githubRelease.body = 'releaseNotes';
    const input = perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' });

    await runPipeline(input, config, { ...options, releaseNotes: { 'pkg-a': 'A' } });

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': 'A', 'pkg-b/1.2.3': GENERATED });
    expect(warningsNaming('pkg-b/1.2.3')).toHaveLength(1);
    expect(warningsNaming('pkg-a/1.2.3')).toEqual([]);
  });

  it("should give a tag without release notes its changelog's entries, warning naming it, when body is auto", async () => {
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));

    await runPipeline(input, getDefaultConfig(), { ...options, releaseNotes: { 'pkg-a': 'A' } });

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': 'A', 'pkg-b/1.2.3': '### Fixed\n\n- Fix pkg-b' });
    expect(warningsNaming('pkg-b/1.2.3')).toHaveLength(1);
    expect(warningsNaming('pkg-a/1.2.3')).toEqual([]);
  });

  it('should escape mentions in a changelog body', async () => {
    const input = syncInput('v1.2.3');
    input.changelogs = [changelog('monorepo', "Handle @octocat's case")];

    await runPipeline(recordChangelogTags(input), getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({ 'v1.2.3': "### Fixed\n\n- Handle `@octocat`'s case" });
  });

  function placeholderInput(synthetic: boolean): VersionOutput {
    const input = perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' });
    input.changelogs[1] = {
      ...changelog('pkg-b', 'Update version to 1.2.3'),
      entries: [{ type: 'changed', description: 'Update version to 1.2.3', ...(synthetic ? { synthetic } : {}) }],
    };
    return recordChangelogTags(input);
  }

  it('should link refs to the workflow repository when the changelog has no repo URL', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    const input = syncInput('v1.2.3');
    input.changelogs = [
      {
        ...changelog('monorepo', ''),
        entries: [{ type: 'fixed', description: 'Fix it', prNumber: '42', issueIds: ['#42'] }],
      },
    ];

    await runPipeline(recordChangelogTags(input), getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({
      'v1.2.3': '### Fixed\n\n- Fix it (PR [#42](https://github.com/owner/repo/pull/42))',
    });
  });

  it('should end a changelog body with the shared-package entries, and leave out repo-level ones', async () => {
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));
    input.sharedEntries = [
      { type: 'fix', description: 'Fix the bundled core', sharedPackage: true },
      { type: 'ci', description: 'Pin the CI runner' },
    ];

    await runPipeline(input, getDefaultConfig(), options);

    const block = '### Project-wide changes\n\n#### Fixed\n\n- Fix the bundled core';
    expect(releaseBodies()).toEqual({
      'pkg-a/1.2.3': `### Fixed\n\n- Fix pkg-a\n\n${block}`,
      'pkg-b/1.2.3': `### Fixed\n\n- Fix pkg-b\n\n${block}`,
    });
  });

  it("should render the shared-package entries' refs per notes.changelog", async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    fs.writeFileSync(
      path.join(workspace, 'releasekit.config.json'),
      JSON.stringify({ notes: { changelog: { refs: 'strip' } }, publish: { githubRelease: { body: 'changelog' } } }),
    );
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3' }));
    input.sharedEntries = [
      { type: 'fix', description: 'Fix the bundled core', prNumber: '42', issueIds: ['#42'], sharedPackage: true },
    ];

    await runPipeline(input, loadConfig({ cwd: workspace }), options);

    expect(releaseBodies()['pkg-a/1.2.3']).toBe(
      '### Fixed\n\n- Fix pkg-a\n\n### Project-wide changes\n\n#### Fixed\n\n- Fix the bundled core',
    );
  });

  it("should end a changelog body with the package's recorded shared-package entries, not the run's", async () => {
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));
    const fix = { type: 'fix', description: 'Fix the bundled core', sharedPackage: true };
    input.sharedEntries = [fix];
    input.changelogs = input.changelogs.map((c) => ({
      ...c,
      sharedPackageEntries: c.packageName === 'pkg-a' ? [fix] : [],
    }));

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({
      'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a\n\n### Project-wide changes\n\n#### Fixed\n\n- Fix the bundled core',
      'pkg-b/1.2.3': '### Fixed\n\n- Fix pkg-b',
    });
  });

  it("should end a primary's changelog body with its bundled packages' releases", async () => {
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));
    input.changelogs = input.changelogs.map((c) =>
      c.packageName === 'pkg-a'
        ? {
            ...c,
            bundled: [
              { packageName: 'lib', versions: ['1.0.1'] },
              { packageName: 'pkg-b', versions: ['1.2.3'] },
            ],
          }
        : c,
    );
    input.bundledReleases = [
      { packageName: 'lib', version: '1.0.1', entries: [{ type: 'fix', description: 'Fix lib' }] },
    ];

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseBodies()['pkg-a/1.2.3']).toBe(
      '### Fixed\n\n- Fix pkg-a\n\n### lib 1.0.1\n\n#### Fixed\n\n- Fix lib\n\n### pkg-b 1.2.3\n\n#### Fixed\n\n- Fix pkg-b',
    );
  });

  it("should link a bundled package's own release unless skipPackages leaves it without one", async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));
    input.changelogs = input.changelogs.map((c) =>
      c.packageName === 'pkg-a' ? { ...c, bundled: [{ packageName: 'pkg-b', versions: ['1.2.3'] }] } : c,
    );
    const config = getDefaultConfig();

    await runPipeline(input, config, options);
    const linked = releaseBodies()['pkg-a/1.2.3'];
    vi.mocked(execCommand).mockClear();
    await runPipeline(
      input,
      { ...config, githubRelease: { ...config.githubRelease, skipPackages: ['pkg-b'] } },
      options,
    );

    expect(linked).toBe(
      '### Fixed\n\n- Fix pkg-a\n\n### pkg-b 1.2.3\n\n' +
        'Release notes: [1.2.3](https://github.com/owner/repo/releases/tag/pkg-b%2F1.2.3)',
    );
    expect(releaseBodies()['pkg-a/1.2.3']).toBe(
      '### Fixed\n\n- Fix pkg-a\n\n### pkg-b 1.2.3\n\n#### Fixed\n\n- Fix pkg-b',
    );
  });

  it('should give a primary with only a placeholder of its own its bundled sections as the changelog body', async () => {
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));
    input.changelogs = input.changelogs.map((c) =>
      c.packageName === 'pkg-a'
        ? {
            ...c,
            entries: [{ type: 'changed', description: 'Update version to 1.2.3', synthetic: true }],
            bundled: [{ packageName: 'pkg-b', versions: ['1.2.3'] }],
          }
        : c,
    );

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseBodies()['pkg-a/1.2.3']).toBe('### pkg-b 1.2.3\n\n#### Fixed\n\n- Fix pkg-b');
  });

  it('should give a fixed-group carry with shared entries its project-wide changelog when body is auto', async () => {
    const input = placeholderInput(true);
    input.strategy = 'group';
    const shared = { type: 'fix', description: 'Fix the shared core', sharedPackage: true };
    input.sharedEntries = [shared];
    input.changelogs = input.changelogs.map((c) => ({
      ...c,
      sharedPackageEntries: c.packageName === 'pkg-b' ? [shared] : [],
    }));

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({
      'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a',
      'pkg-b/1.2.3': '### Project-wide changes\n\n#### Fixed\n\n- Fix the shared core',
    });
  });

  it('should not link refs to github.com for a workflow on another GitHub server', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    vi.stubEnv('GITHUB_SERVER_URL', 'https://github.example.com');
    const input = syncInput('v1.2.3');
    input.changelogs = [
      {
        ...changelog('monorepo', ''),
        entries: [{ type: 'fixed', description: 'Fix it', prNumber: '42', issueIds: ['#42'] }],
      },
    ];

    await runPipeline(recordChangelogTags(input), getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({ 'v1.2.3': '### Fixed\n\n- Fix it (\\#42)' });
  });

  it.each([
    [{ refs: 'strip' }, '- Fix it'],
    [{ refs: 'escape' }, '- Fix it (\\#42)'],
    [{}, '- Fix it (PR [#42](https://github.com/owner/repo/pull/42))'],
    [false, '- Fix it (PR [#42](https://github.com/owner/repo/pull/42))'],
  ])("should render a changelog body's refs per notes.changelog %j", async (changelogConfig, line) => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    fs.writeFileSync(
      path.join(workspace, 'releasekit.config.json'),
      JSON.stringify({ notes: { changelog: changelogConfig }, publish: { githubRelease: { body: 'changelog' } } }),
    );
    const input = syncInput('v1.2.3');
    input.changelogs = [
      {
        ...changelog('monorepo', ''),
        entries: [{ type: 'fixed', description: 'Fix it', prNumber: '42', issueIds: ['#42'] }],
      },
    ];

    await runPipeline(recordChangelogTags(input), loadConfig({ cwd: workspace }), options);

    expect(releaseBodies()).toEqual({ 'v1.2.3': `### Fixed\n\n${line}` });
  });

  it.each([
    ['a lockstep carry', true],
    ['a package with no changes of its own', false],
  ])('should give %s generated notes when body is auto', async (_, synthetic) => {
    await runPipeline(placeholderInput(synthetic), getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a', 'pkg-b/1.2.3': GENERATED });
  });

  it('should give a lockstep carry its placeholder when body is changelog', async () => {
    const config = getDefaultConfig();
    config.githubRelease.body = 'changelog';

    await runPipeline(placeholderInput(true), config, options);

    expect(releaseBodies()).toEqual({
      'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a',
      'pkg-b/1.2.3': '### Changed\n\n- Update version to 1.2.3',
    });
  });

  it('should give one release for several tags generated notes when body is auto', async () => {
    const config = getDefaultConfig();
    config.githubRelease.perPackage = false;
    const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));

    await runPipeline(input, config, options);

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': GENERATED });
  });

  it.each(['release-1.2.3', 'app-v1.2.3'])(
    'should give a sync release tagged %s the sole changelog when body is auto and release notes are disabled',
    async (tag) => {
      await runPipeline(recordChangelogTags(syncInput(tag)), getDefaultConfig(), options);

      expect(releaseBodies()).toEqual({ [tag]: '### Fixed\n\n- Fix the sync release' });
      expect(warnMock).not.toHaveBeenCalled();
    },
  );

  it('should warn naming only the tag with neither release notes nor a changelog when body is auto', async () => {
    const input = perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' });
    input.changelogs = input.changelogs.filter((c) => c.packageName === 'pkg-a');

    await runPipeline(recordChangelogTags(input), getDefaultConfig(), options);

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a', 'pkg-b/1.2.3': GENERATED });
    expect(warningsNaming('pkg-b/1.2.3')).toHaveLength(1);
    expect(warningsNaming('pkg-a/1.2.3')).toEqual([]);
  });

  it('should warn naming only the tag no changelog matches when body is changelog', async () => {
    const config = getDefaultConfig();
    config.githubRelease.body = 'changelog';
    const input = perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' });
    input.changelogs = input.changelogs.filter((c) => c.packageName === 'pkg-a');

    await runPipeline(input, config, options);

    expect(releaseBodies()).toEqual({ 'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a', 'pkg-b/1.2.3': GENERATED });
    expect(warningsNaming('pkg-b/1.2.3')).toHaveLength(1);
    expect(warningsNaming('pkg-a/1.2.3')).toEqual([]);
  });

  it('should skip the release for a package in skipPackages whose tag comes from a custom template', async () => {
    const config = getDefaultConfig();
    config.githubRelease.skipPackages = ['pkg-a'];

    await runPipeline(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }), config, options);

    expect(Object.keys(releaseBodies())).toEqual(['pkg-b/1.2.3']);
  });

  it("should not skip a package whose name starts with a skipped package's name", async () => {
    const config = getDefaultConfig();
    config.githubRelease.skipPackages = ['pkg'];

    await runPipeline(perPackageInput({ pkg: 'pkg-v1.2.3', 'pkg-2': 'pkg-2-v1.2.3' }), config, options);

    expect(Object.keys(releaseBodies())).toEqual(['pkg-2-v1.2.3']);
  });

  it('should skip the release for a package listed under the name its tag uses', async () => {
    const config = getDefaultConfig();
    config.githubRelease.skipPackages = ['scope-pkg-a'];

    await runPipeline(
      perPackageInput({ '@scope/pkg-a': 'scope-pkg-a@v1.2.3', 'pkg-b': 'pkg-b@v1.2.3' }),
      config,
      options,
    );

    expect(Object.keys(releaseBodies())).toEqual(['pkg-b@v1.2.3']);
  });

  it("should title a release with its package's name and version", async () => {
    const input = perPackageInput({
      'pkg-a': 'pkg-a/1.2.3',
      '@scope/pkg-b': '@scope/pkg-b@v1.2.3',
      'pkg-c': 'pkg-c-dev1.2.3',
    });

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseTitles()).toEqual({
      'pkg-a/1.2.3': 'pkg-a: 1.2.3',
      '@scope/pkg-b@v1.2.3': '@scope/pkg-b: v1.2.3',
      'pkg-c-dev1.2.3': 'pkg-c: 1.2.3',
    });
  });

  it.each([
    ['pkg-a', 'v1.2.3'],
    ['pkg-a', 'release-1.2.3'],
    ['app', 'myapp-1.2.3'],
  ])("should title %s's release with its tag %s, which doesn't start with the package name", async (name, tag) => {
    const input: VersionOutput = {
      dryRun: false,
      strategy: 'single',
      updates: [update(name, tag)],
      changelogs: [],
      tags: [tag],
    };

    await runPipeline(input, getDefaultConfig(), options);

    expect(releaseTitles()).toEqual({ [tag]: tag });
  });

  describe('with each changelog recording its tag', () => {
    function sharedTagInput(): VersionOutput {
      return recordChangelogTags({
        dryRun: false,
        strategy: 'async',
        updates: [update('pkg-a', 'release-1.2.3'), update('pkg-b', 'release-1.2.3'), update('pkg-c', 'pkg-c-v1.2.3')],
        changelogs: ['pkg-a', 'pkg-b', 'pkg-c'].map((name) => changelog(name, `Fix ${name}`)),
        tags: ['release-1.2.3', 'pkg-c-v1.2.3'],
      });
    }

    it.each(['release-1.2.3', 'v1.2.3'])(
      "should give a sync release tagged %s its changelog's notes over a stale key",
      async (tag) => {
        await runPipeline(recordChangelogTags(syncInput(tag)), getDefaultConfig(), {
          ...options,
          releaseNotes: { monorepo: 'X', 'pkg-a': 'stale' },
        });

        expect(releaseBodies()).toEqual({ [tag]: 'X' });
      },
    );

    it.each([
      ['auto', { 'pkg-a/1.2.3': 'A', 'pkg-b/1.2.3': 'B' }],
      ['changelog', { 'pkg-a/1.2.3': '### Fixed\n\n- Fix pkg-a', 'pkg-b/1.2.3': '### Fixed\n\n- Fix pkg-b' }],
    ] as const)(
      "should give each per-package tag from a custom template its own package's body when body is %s",
      async (body, expected) => {
        const config = getDefaultConfig();
        config.githubRelease.body = body;
        const input = recordChangelogTags(perPackageInput({ 'pkg-a': 'pkg-a/1.2.3', 'pkg-b': 'pkg-b/1.2.3' }));

        await runPipeline(input, config, { ...options, releaseNotes: { 'pkg-a': 'A', 'pkg-b': 'B' } });

        expect(releaseBodies()).toEqual(expected);
        expect(warnMock).not.toHaveBeenCalled();
      },
    );

    it('should use the notes of the only package that has any when several share a tag', async () => {
      await runPipeline(sharedTagInput(), getDefaultConfig(), {
        ...options,
        releaseNotes: { 'pkg-a': 'A', 'pkg-c': 'C' },
      });

      expect(releaseBodies()).toEqual({ 'release-1.2.3': 'A', 'pkg-c-v1.2.3': 'C' });
    });

    it('should use generated notes when more than one package sharing a tag has notes', async () => {
      await runPipeline(sharedTagInput(), getDefaultConfig(), {
        ...options,
        releaseNotes: { 'pkg-a': 'A', 'pkg-b': 'B', 'pkg-c': 'C' },
      });

      expect(releaseBodies()).toEqual({ 'release-1.2.3': GENERATED, 'pkg-c-v1.2.3': 'C' });
    });
  });

  it.each([
    ['succeeds', recordNotesFile],
    [
      'fails',
      async (command: string, args: string[]) => {
        await recordNotesFile(command, args);
        throw new Error('gh failed');
      },
    ],
  ])('should pass the body through a notes file it removes when gh %s', async (_, implementation) => {
    vi.mocked(execCommand).mockImplementation(async (command, args) =>
      command === 'gh' ? implementation(command, args) : recordNotesFile(command, args),
    );

    await runPipeline(syncInput('v1.2.3'), getDefaultConfig(), { ...options, releaseNotes: { monorepo: 'X' } });

    const [args] = releaseCreateCalls();
    const notesPath = args?.[args.indexOf('--notes-file') + 1] as string;
    expect(releaseBodies()).toEqual({ 'v1.2.3': 'X' });
    expect(args).not.toContain('--notes');
    expect(fs.existsSync(notesPath)).toBe(false);
  });

  it("should cut a body over GitHub's limit at a line break, warning naming the tag", async () => {
    const line = '- Fix something\n';
    const notes = line.repeat(200_000 / line.length);

    await runPipeline(syncInput('v1.2.3'), getDefaultConfig(), { ...options, releaseNotes: { monorepo: notes } });

    const body = releaseBodies()['v1.2.3'] as string;
    const note = '\n\n…(truncated; see CHANGELOG.md for the full list)';
    expect(notes).toHaveLength(200_000);
    expect(body.length).toBeLessThanOrEqual(125_000);
    expect(body.endsWith(note)).toBe(true);
    expect(notes.startsWith(`${body.slice(0, -note.length)}\n`)).toBe(true);
    expect(warningsNaming('v1.2.3')).toHaveLength(1);
  });
});
