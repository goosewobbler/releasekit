import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitCommand } from '../../../src/commands/init-command.js';
import { createReleaseCommand } from '../../../src/commands/release-command.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

interface Pkg {
  dir: string;
  name: string;
  version?: string;
}

// Runs the real version engine, whose first import can exceed the 5s default under a full turbo run.
describe("releasekit init: adopting a project's releases", { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let previousCwd: string;
  let output: string[];

  beforeEach(() => {
    previousCwd = process.cwd();
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GITHUB_EVENT_NAME', '');
    vi.stubEnv('GITHUB_EVENT_PATH', '');
    vi.stubEnv('GITHUB_REPOSITORY', '');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    output = [];
    vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
      output.push(String(message));
    });
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rk-init-record-')));
    repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: unknown): void {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), typeof content === 'string' ? content : JSON.stringify(content));
  }

  function monorepo(packages: Pkg[]): void {
    write('package.json', { name: 'root', version: '0.0.0', private: true });
    write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
    setVersions(packages);
  }

  function setVersions(packages: Pkg[]): void {
    for (const { dir, name, version = '1.0.0' } of packages) {
      write(join(dir, 'package.json'), { name, version });
    }
  }

  function commit(message: string, ...tags: string[]): string {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--allow-empty', '-m', message);
    for (const tag of tags) {
      git(repo, 'tag', tag);
    }
    return git(repo, 'rev-parse', 'HEAD');
  }

  const init = (...args: string[]) => createInitCommand().parseAsync(['node', 'init', ...args]);
  const record = () => JSON.parse(readFileSync(join(repo, 'releasekit.versions.json'), 'utf-8'));
  const config = () => JSON.parse(readFileSync(join(repo, 'releasekit.config.json'), 'utf-8'));
  const printed = () => output.join('\n');

  /** The next release's tags and previous tags, from a dry run of the version step. */
  async function nextRelease(): Promise<{ tags: string[]; previous: Array<string | undefined> }> {
    const result = join(root, 'result.json');
    await createReleaseCommand().parseAsync([
      'node',
      'release',
      '--dry-run',
      '--skip-notes',
      '--json',
      '--output',
      result,
      '--project-dir',
      repo,
    ]);
    const { versionOutput } = JSON.parse(readFileSync(result, 'utf-8')).data;
    return {
      tags: versionOutput.tags,
      previous: versionOutput.updates.map((update: { previousVersion?: string }) => update.previousVersion),
    };
  }

  const scoped: Pkg[] = [
    { dir: 'packages/a', name: '@scope/a', version: '1.2.0' },
    { dir: 'packages/b', name: '@scope/b', version: '2.0.0' },
  ];

  it("should read a scoped monorepo's name@version tags", async () => {
    monorepo([{ ...scoped[0], version: '1.1.0' }, scoped[1]]);
    const old = commit('chore: release', '@scope/a@1.1.0', '@scope/b@2.0.0');
    setVersions(scoped);
    const at = commit('chore: release', '@scope/a@1.2.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at: old },
    });
    expect(printed()).toContain(`from \${fullPackageName}@\${version} tags`);
    expect(printed()).toContain('@scope/a: 1.2.0 (@scope/a@1.2.0)');
    expect(config().version).toEqual({
      tagTemplate: `\${fullPackageName}@\${version}`,
      packageSpecificTags: true,
      sync: false,
    });
    expect(printed()).toContain(
      `tagTemplate: "\${fullPackageName}@\${version}", from tags such as @scope/a@1.2.0, @scope/b@2.0.0`,
    );
    expect(printed()).toContain("sync: false, from the packages' versions, such as @scope/a 1.2.0 and @scope/b 2.0.0");
    expect(printed()).toContain("Remove the tag settings to switch to ReleaseKit's tags");
  });

  describe.each([
    { shape: `v\${version}`, tag: (v: string) => `v${v}`, settings: undefined },
    { shape: `\${version}`, tag: (v: string) => v, settings: { versionPrefix: '' } },
    {
      shape: `\${packageName}@v\${version}`,
      tag: (v: string) => `scope-solo@v${v}`,
      settings: { packageSpecificTags: true },
    },
    {
      shape: `\${fullPackageName}@\${version}`,
      tag: (v: string) => `@scope/solo@${v}`,
      settings: { tagTemplate: `\${fullPackageName}@\${version}`, packageSpecificTags: true },
    },
    {
      shape: `\${unscopedPackageName}-v\${version}`,
      tag: (v: string) => `solo-v${v}`,
      settings: { tagTemplate: `\${unscopedPackageName}-v\${version}`, packageSpecificTags: true },
    },
    {
      shape: `releases/\${version}`,
      flag: true,
      tag: (v: string) => `releases/${v}`,
      settings: { tagTemplate: `releases/\${version}` },
    },
    {
      shape: `\${prefix}\${packageName}-\${version}`,
      flag: true,
      tag: (v: string) => `vscope-solo-${v}`,
      settings: { tagTemplate: `v\${packageName}-\${version}`, packageSpecificTags: true },
    },
  ])('$shape tags', ({ shape, flag, tag, settings }) => {
    it('should write the settings that continue the series', async () => {
      write('package.json', { name: '@scope/solo', version: '1.2.3' });
      commit('chore: release', tag('1.2.3'));
      write('index.js', '// fixed\n');
      commit('fix: correct a typo');

      await init(...(flag ? ['--tag-template', shape] : []));

      expect(config().version).toEqual(settings);
      expect(await nextRelease()).toEqual({ tags: [tag('1.2.4')], previous: [tag('1.2.3')] });
    });
  });

  it('should keep sync for per-package tags of one version, and say what it does', async () => {
    monorepo([
      { dir: 'packages/a', name: '@scope/a' },
      { dir: 'packages/b', name: '@scope/b' },
    ]);
    commit('chore: release', '@scope/a@1.0.0', '@scope/b@1.0.0');

    await init();

    expect(config().version).toEqual({ tagTemplate: `\${fullPackageName}@\${version}`, packageSpecificTags: true });
    expect(printed()).toContain('Every package has the same version, and sync keeps them on one');
  });

  it('should include private packages that have per-package tags, and skip the ones that have none', async () => {
    monorepo([{ dir: 'packages/a', name: '@scope/a' }]);
    write('packages/app/package.json', { name: 'app', version: '0.4.0', private: true });
    write('packages/docs/package.json', { name: 'docs', version: '0.0.0', private: true });
    const at = commit('chore: release', '@scope/a@1.0.0', 'app@0.4.0');

    await init();

    expect(config().version).toEqual({
      tagTemplate: `\${fullPackageName}@\${version}`,
      packageSpecificTags: true,
      sync: false,
      includePrivate: true,
      skip: ['docs'],
    });
    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.0.0', at },
      'packages/app': { name: 'app', version: '0.4.0', at },
    });
    expect(printed()).toContain("includePrivate: true, from private packages' tags, such as app@0.4.0");
    expect(printed()).toContain('skip: ["docs"], from private packages with no release tag');
  });

  it('should write the tag settings with --force once the record is complete', async () => {
    monorepo(scoped);
    commit('chore: release', '@scope/a@1.2.0', '@scope/b@2.0.0');
    await init();

    await init('--force');

    expect(config().version).toEqual({
      tagTemplate: `\${fullPackageName}@\${version}`,
      packageSpecificTags: true,
      sync: false,
    });
  });

  it("should read a private-only monorepo's per-package tags", async () => {
    monorepo([]);
    write('packages/app/package.json', { name: 'app', version: '1.2.3', private: true });
    const at = commit('chore: release', 'app@1.2.3');

    await init();

    expect(config().version).toEqual({
      tagTemplate: `\${fullPackageName}@\${version}`,
      packageSpecificTags: true,
      includePrivate: true,
    });
    expect(record()).toEqual({ 'packages/app': { name: 'app', version: '1.2.3', at } });
  });

  it("should read a private package's repo-wide tags where it's the only package", async () => {
    write('package.json', { name: 'app', version: '1.2.3', private: true });
    const at = commit('chore: release', 'v1.2.3');

    await init();

    expect(config().version).toEqual({ includePrivate: true });
    expect(record()).toEqual({ '.': { name: 'app', version: '1.2.3', at } });
  });

  it("should start a new series for tags in a shape ReleaseKit's tags can't take", async () => {
    write('package.json', { name: 'solo', version: '1.2.3' });
    const at = commit('chore: release', 'releases/2026.1.0/1.2.3');

    await init('--tag-template', `releases/2026.1.0/\${version}`);

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.2.3', at } });
    expect(config().version).toBeUndefined();
    expect(printed()).toContain(
      `ReleaseKit's tags start a new series: ReleaseKit's tags end with their version and hold no other, which releases/2026.1.0/\${version} doesn't`,
    );
  });

  it("should include a private-only project's packages for tags in a shape ReleaseKit's tags can't take", async () => {
    write('package.json', { name: 'app', version: '1.2.3', private: true });
    const at = commit('chore: release', 'releases/2026.1.0/1.2.3');

    await init('--tag-template', `releases/2026.1.0/\${version}`);

    expect(record()).toEqual({ '.': { name: 'app', version: '1.2.3', at } });
    expect(config().version).toEqual({ includePrivate: true });
  });

  it("should read ReleaseKit's defaults with --force, not the config it replaces", async () => {
    write('releasekit.config.json', { version: { skip: ['@scope/b'], includePrivate: true } });
    monorepo(scoped);
    write('packages/app/package.json', { name: 'app', version: '0.4.0', private: true });
    commit('chore: release', '@scope/a@1.2.0', '@scope/b@2.0.0', 'app@0.4.0');

    await init('--force');

    expect(Object.keys(record())).toEqual(['packages/a', 'packages/app', 'packages/b']);
    expect(printed().match(/app: 0\.4\.0/g)).toHaveLength(1);
    expect(config().version).toEqual({
      tagTemplate: `\${fullPackageName}@\${version}`,
      packageSpecificTags: true,
      sync: false,
      includePrivate: true,
    });
  });

  it("should leave an existing config as it is and report where it differs from the repo's releases", async () => {
    const existing = { version: { packageSpecificTags: true }, publish: { npm: { enabled: false } } };
    write('releasekit.config.json', existing);
    monorepo(scoped);
    write('packages/app/package.json', { name: 'app', version: '0.4.0', private: true });
    write('packages/docs/package.json', { name: 'docs', version: '0.0.0', private: true });
    commit('chore: release', '@scope/a@1.2.0', '@scope/b@2.0.0', 'app@0.4.0');

    await init();

    expect(config()).toEqual(existing);
    expect(Object.keys(record())).toEqual(['packages/a', 'packages/b']);
    expect(printed()).toContain("releasekit.config.json differs from the repo's releases");
    expect(printed()).toContain(
      `tagTemplate: "\${fullPackageName}@\${version}" from tags such as @scope/a@1.2.0, @scope/b@2.0.0, but the config gives "\${packageName}@v\${version}"`,
    );
    expect(printed()).toContain('sync: false from');
    expect(printed()).toContain('includePrivate: true from');
    expect(printed()).toContain('skip: ["docs"] from private packages with no release tag, but the config gives []');
  });

  it("should report a kept config that leaves out a private-only project's tagged packages", async () => {
    const existing = { publish: { npm: { enabled: false } } };
    write('releasekit.config.json', existing);
    monorepo([]);
    write('packages/app/package.json', { name: 'app', version: '1.2.3', private: true });
    commit('chore: release', 'app@1.2.3');

    await init();

    expect(config()).toEqual(existing);
    expect(printed()).toContain('includePrivate: true from');
  });

  it('should write the config and no record in a project with no package yet', async () => {
    await init();

    expect(existsSync(join(repo, 'releasekit.config.json'))).toBe(true);
    expect(existsSync(join(repo, 'releasekit.versions.json'))).toBe(false);
    expect(printed()).toContain('Run init again once the project has a package');
  });

  it('should keep a JSONC config', async () => {
    write('releasekit.config.jsonc', `{\n  // Published by hand\n  "publish": { "npm": { "enabled": false } }\n}`);
    write('package.json', { name: 'solo', version: '1.4.0' });
    const at = commit('chore: release', 'releases/1.4.0');

    await init('--tag-template', `releases/\${version}`);

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.4.0', at } });
    expect(existsSync(join(repo, 'releasekit.config.json'))).toBe(false);
  });

  it('should replace a config that no longer loads with --force', async () => {
    write('releasekit.config.json', { version: { removedOption: true } });
    write('package.json', { name: 'solo', version: '1.4.0' });
    const at = commit('chore: release', 'v1.4.0');

    await init('--force');

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.4.0', at } });
    expect(JSON.parse(readFileSync(join(repo, 'releasekit.config.json'), 'utf-8')).version).toBeUndefined();
  });

  it("should leave out a package whose manifest disagrees with its tag, and add it on a re-run once it's tagged", async () => {
    monorepo([scoped[0], { ...scoped[1], version: '2.1.0' }]);
    const at = commit('chore: release', '@scope/a@1.2.0', '@scope/b@2.0.0');

    await init();

    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
    expect(printed()).toContain('@scope/b: no entry, so it starts from its manifest');
    expect(printed()).toContain('its latest tag, @scope/b@2.0.0, has 2.0.0, but its manifest has 2.1.0');
    expect(config().version.sync).toBe(false);

    const edited = { 'packages/a': { name: '@scope/a', version: '1.2.0', at: 'edited' } };
    write('releasekit.versions.json', edited);
    write('packages/c/package.json', { name: 'c', version: '0.3.0' });
    const tagged = commit('chore: release', '@scope/b@2.1.0', 'c@0.3.0');

    await init();

    expect(record()).toEqual({
      ...edited,
      'packages/b': { name: '@scope/b', version: '2.1.0', at: tagged },
      'packages/c': { name: 'c', version: '0.3.0', at: tagged },
    });
  });

  it('should write an empty record for a repo with no release tags', async () => {
    monorepo(scoped);
    commit('chore: init');

    await init();

    expect(record()).toEqual({});
    expect(printed()).toContain('the repo has no release tags');
    expect(config().version).toBeUndefined();
    expect(printed()).toContain("ReleaseKit's tags start a new series");
  });

  it('should ask for --tag-template when the tags have more than one shape', async () => {
    monorepo([{ dir: 'packages/a', name: 'a', version: '1.2.0' }]);
    const at = commit('chore: release', 'v1.2.0', 'a@1.1.0');

    await expect(init()).rejects.toThrow('process.exit(1)');
    expect(printed()).toContain('Pass --tag-template to choose one');
    expect(existsSync(join(repo, 'releasekit.config.json'))).toBe(false);

    await init('--tag-template', `v\${version}`);
    expect(record()).toEqual({ 'packages/a': { name: 'a', version: '1.2.0', at } });

    await init();
    expect(printed()).toContain('already has an entry for every package');

    await init('--force');
    expect(printed()).toContain(
      "ReleaseKit's tags start a new series: the repo's tags have more than one shape (${fullPackageName}@${version}, v${version}), so pass --tag-template to keep one",
    );
  });

  it("should show tags in a shape init doesn't know, and refuse a template it can't fill in", async () => {
    write('package.json', { name: 'solo', version: '1.2.0' });
    commit('chore: release', 'rel_1.2.0');

    await init();
    expect(record()).toEqual({});
    expect(printed()).toContain("none of the repo's tags, such as rel_1.2.0, has a shape init knows");
    expect(config().version).toBeUndefined();
    expect(printed()).toContain("ReleaseKit's tags start a new series");

    await expect(init('--tag-template', `\${repo}_\${version}`)).rejects.toThrow('process.exit(1)');
    expect(printed()).toContain("uses ${repo}, which init can't fill in");
  });

  it("should compute the next release from init's entries", async () => {
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    monorepo([
      { dir: 'packages/a', name: '@scope/a' },
      { dir: 'packages/b', name: '@scope/b' },
    ]);
    write('packages/a/index.js', '// 1\n');
    commit('feat!: drop the old API');
    const at = commit('chore: release', '@scope/a@1.0.0', '@scope/b@1.0.0');

    await init();
    write('releasekit.config.json', {
      version: { sync: false, packageSpecificTags: true },
      publish: { npm: { enabled: false } },
    });
    commit('chore: adopt releasekit');
    write('packages/a/index.js', '// 2\n');
    const fixed = commit('fix: correct a typo');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main', '--tags');

    await createReleaseCommand().parseAsync([
      'node',
      'release',
      '--skip-notes',
      '--skip-github-release',
      '--skip-verification',
      '--project-dir',
      repo,
    ]);

    expect(JSON.parse(git(repo, 'show', 'HEAD:releasekit.versions.json'))).toEqual({
      'packages/a': { name: '@scope/a', version: '1.0.1', at: fixed },
      'packages/b': { name: '@scope/b', version: '1.0.0', at },
    });
  });
});
