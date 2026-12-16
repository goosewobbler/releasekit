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
describe('releasekit init: the version record', { timeout: 30_000 }, () => {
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
  const printed = () => output.join('\n');

  const scoped: Pkg[] = [
    { dir: 'packages/a', name: '@scope/a', version: '1.2.0' },
    { dir: 'packages/b', name: '@scope/b', version: '2.0.0' },
  ];

  it("should read a scoped changesets monorepo's tags", async () => {
    write('.changeset/config.json', { baseBranch: 'main' });
    monorepo([{ ...scoped[0], version: '1.1.0' }, scoped[1]]);
    const old = commit('chore: release', '@scope/a@1.1.0', '@scope/b@2.0.0');
    setVersions(scoped);
    const at = commit('chore: release', '@scope/a@1.2.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at: old },
    });
    expect(printed()).toContain('from changesets tags');
    expect(printed()).toContain('@scope/a: 1.2.0 (@scope/a@1.2.0)');
  });

  it("should leave out a private package changesets doesn't tag", async () => {
    write('.changeset/config.json', {});
    write('releasekit.config.json', { version: { includePrivate: true } });
    monorepo([scoped[0]]);
    write('packages/p/package.json', { name: 'p', version: '1.0.0', private: true });
    const at = commit('chore: release', '@scope/a@1.2.0', 'p@1.0.0');

    await init();

    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
    expect(printed()).toContain("changesets doesn't tag private packages");
  });

  it("should read a single-package changesets repo's v tags", async () => {
    write('.changeset/config.json', {});
    write('package.json', { name: 'solo', version: '3.1.0' });
    const at = commit('chore: release', 'v3.1.0');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '3.1.0', at } });
  });

  it("should read lerna's independent tags with its separator", async () => {
    write('lerna.json', { version: 'independent', command: { version: { tagVersionSeparator: '#' } } });
    monorepo(scoped);
    const at = commit('chore: release', '@scope/a#1.2.0', '@scope/b#2.0.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
  });

  it("should give every package lerna's fixed version", async () => {
    write('lerna.json', { version: '1.4.0', tagVersionPrefix: 'release-' });
    monorepo([
      { dir: 'packages/a', name: 'a', version: '1.4.0' },
      { dir: 'packages/b', name: 'b', version: '1.4.0' },
    ]);
    const at = commit('chore: release', 'release-1.4.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: 'a', version: '1.4.0', at },
      'packages/b': { name: 'b', version: '1.4.0', at },
    });
  });

  it("should give a package lerna's fixed mode didn't bump the tag of its own version", async () => {
    write('lerna.json', { version: '1.4.0' });
    monorepo([
      { dir: 'packages/a', name: 'a', version: '1.3.0' },
      { dir: 'packages/b', name: 'b', version: '1.3.0' },
    ]);
    const old = commit('chore: release', 'v1.3.0');
    setVersions([{ dir: 'packages/a', name: 'a', version: '1.4.0' }]);
    const at = commit('chore: release', 'v1.4.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: 'a', version: '1.4.0', at },
      'packages/b': { name: 'b', version: '1.3.0', at: old },
    });
    expect(printed()).toContain('b: 1.3.0 (v1.3.0)');
  });

  it("should read release-it's tagName", async () => {
    write('.release-it.json', { git: { tagName: `release/\${version}` } });
    write('package.json', { name: 'solo', version: '1.0.1' });
    const at = commit('chore: release', 'release/1.0.1', 'v9.0.0');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.0.1', at } });
  });

  it("should confirm a JS release-it config's default from the tags", async () => {
    write('.release-it.js', `module.exports = { git: { tagName: "\${version}" } };`);
    write('package.json', { name: 'solo', version: '1.0.1' });
    const at = commit('chore: release', '1.0.1');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.0.1', at } });
  });

  it("should take semantic-release's tag version over a placeholder manifest version", async () => {
    write('.releaserc', `tagFormat: rel/v\${version}\nbranches: [main]\n`);
    write('package.json', { name: 'solo', version: '0.0.0-development' });
    const at = commit('chore: release', 'rel/v4.2.0');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '4.2.0', at } });
  });

  it("should read release-please's component tags and check its manifest", async () => {
    write('release-please-config.json', {
      packages: { 'packages/a': {}, 'packages/b': { component: 'bee' }, 'packages/c': {} },
    });
    write('.release-please-manifest.json', { 'packages/a': '1.2.0', 'packages/b': '2.0.0', 'packages/c': '3.1.0' });
    monorepo([...scoped, { dir: 'packages/c', name: 'c', version: '3.0.0' }, { dir: 'packages/d', name: 'd' }]);
    const at = commit('chore: release', 'a-v1.2.0', 'bee-v2.0.0', 'c-v3.0.0', 'd-v1.0.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
    expect(printed()).toContain('c: no entry, so it starts from its manifest');
    expect(printed()).toContain('.release-please-manifest.json has 3.1.0');
    expect(printed()).toContain('release-please-config.json has no entry for packages/d');
  });

  it("should read ReleaseKit's per-package tags and keep its config", async () => {
    write('releasekit.config.json', { version: { sync: false, packageSpecificTags: true } });
    monorepo(scoped);
    const at = commit('chore: release', 'scope-a@v1.2.0', 'scope-b@v2.0.0');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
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
    expect(printed()).toContain("Replacing releasekit.config.json, which doesn't load");
  });

  it('should match a tag and manifest whose version has build metadata', async () => {
    write('package.json', { name: 'solo', version: '1.4.0+build.5' });
    const at = commit('chore: release', 'v1.4.0+build.5');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.4.0+build.5', at } });
  });

  it('should find tags in a known shape with no tool config, and a custom shape with --tag-template', async () => {
    monorepo(scoped);
    const at = commit('chore: release', '@scope/a@1.2.0', 'release/b/v2.0.0');

    await init();
    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });

    await init('--tag-template', `release/\${unscopedPackageName}/\${prefix}\${version}`);
    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
  });

  it("should keep a prerelease's last stable release", async () => {
    monorepo([{ dir: 'packages/a', name: 'a', version: '1.0.0' }]);
    const stable = commit('chore: release', 'v1.0.0');
    setVersions([{ dir: 'packages/a', name: 'a', version: '2.0.0-rc.1' }]);
    commit('chore: release', 'v2.0.0-rc.0');
    const at = commit('chore: release', 'v2.0.0-rc.1');

    await init();

    expect(record()).toEqual({
      'packages/a': { name: 'a', version: '2.0.0-rc.1', at, lastStable: { version: '1.0.0', at: stable } },
    });
  });

  it("should leave out a package whose manifest disagrees with its tag, and add it on a re-run once it's tagged", async () => {
    write('.changeset/config.json', {});
    monorepo([scoped[0], { ...scoped[1], version: '2.1.0' }]);
    const at = commit('chore: release', '@scope/a@1.2.0', '@scope/b@2.0.0');

    await init();

    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
    expect(printed()).toContain('@scope/b: no entry, so it starts from its manifest');
    expect(printed()).toContain('its latest tag, @scope/b@2.0.0, has 2.0.0, but its manifest has 2.1.0');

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
  });

  it('should ask for the stale config to go when tool configs read different tags', async () => {
    write('.changeset/config.json', {});
    write('lerna.json', { version: '1.2.0' });
    monorepo([{ dir: 'packages/a', name: 'a', version: '1.2.0' }]);
    const at = commit('chore: release', 'v1.2.0');

    await expect(init()).rejects.toThrow('process.exit(1)');
    expect(printed()).toContain('Remove the one you no longer use, or pass --tag-template');
    expect(existsSync(join(repo, 'releasekit.config.json'))).toBe(false);

    rmSync(join(repo, '.changeset'), { recursive: true });
    await init();
    expect(record()).toEqual({ 'packages/a': { name: 'a', version: '1.2.0', at } });

    await init();
    expect(printed()).toContain('already has an entry for every package');
  });

  it("should read the tags past a tool config init can't use", async () => {
    write('.changeset/config.json', {});
    write('.release-it.json', { git: { tagName: `\${repo.project}-v\${version}` } });
    write('.release-please-manifest.json', '{ "packages/a": "1.2.0", }');
    monorepo([scoped[0]]);
    const at = commit('chore: release', '@scope/a@1.2.0');

    await init();

    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
  });

  it("should name the tool config init can't use where no other settles the tags", async () => {
    write('.release-it.json', { git: { tagName: `\${repo.project}-v\${version}` } });
    monorepo([scoped[0]]);
    commit('chore: release', 'a-v1.2.0');

    await expect(init()).rejects.toThrow('process.exit(1)');
    expect(printed()).toContain("uses ${repo.project}, which init can't fill in");
  });

  it("should compute the next release from init's entries", async () => {
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    write('.changeset/config.json', {});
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
