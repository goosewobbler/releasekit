import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initVersionRecord } from '../../src/record/init/initRecord.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

interface Pkg {
  dir: string;
  name: string;
  version?: string;
}

describe('initVersionRecord', { timeout: 30_000 }, () => {
  let repo: string;
  let previousCwd: string;

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'rk-init-record-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    previousCwd = process.cwd();
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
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

  const init = (tagTemplate?: string) => initVersionRecord({ cwd: repo, tagTemplate });
  const record = () => JSON.parse(readFileSync(join(repo, 'releasekit.versions.json'), 'utf-8'));

  const scoped: Pkg[] = [
    { dir: 'packages/a', name: '@scope/a', version: '1.2.0' },
    { dir: 'packages/b', name: '@scope/b', version: '2.0.0' },
  ];

  it("should read a single package's v tags", async () => {
    write('package.json', { name: 'solo', version: '3.1.0' });
    const at = commit('chore: release', 'v3.1.0');

    const result = await init();

    expect(result).toEqual({
      source: `v\${version}`,
      written: [{ name: 'solo', version: '3.1.0', tag: 'v3.1.0' }],
      skipped: [],
      settings: [],
      differences: [],
      lockstep: false,
    });
    expect(record()).toEqual({ '.': { name: 'solo', version: '3.1.0', at } });
  });

  it('should read bare version tags', async () => {
    write('package.json', { name: 'solo', version: '1.0.1' });
    const at = commit('chore: release', '1.0.1');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.0.1', at } });
  });

  it("should read release-please's component tags", async () => {
    monorepo(scoped);
    const at = commit('chore: release', 'a-v1.2.0', 'b-v2.0.0');

    const result = await init();

    expect(result.source).toBe(`\${unscopedPackageName}-v\${version}`);
    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
  });

  it("should read ReleaseKit's per-package tags", async () => {
    monorepo(scoped);
    const at = commit('chore: release', 'scope-a@v1.2.0', 'scope-b@v2.0.0');

    const result = await init();

    expect(result.source).toBe(`\${packageName}@v\${version}`);
    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
  });

  it("should give a package a repo-wide release didn't bump the tag of its own version", async () => {
    monorepo([
      { dir: 'packages/a', name: 'a', version: '1.3.0' },
      { dir: 'packages/b', name: 'b', version: '1.3.0' },
    ]);
    const old = commit('chore: release', 'v1.3.0');
    setVersions([{ dir: 'packages/a', name: 'a', version: '1.4.0' }]);
    const at = commit('chore: release', 'v1.4.0');

    const result = await init();

    expect(record()).toEqual({
      'packages/a': { name: 'a', version: '1.4.0', at },
      'packages/b': { name: 'b', version: '1.3.0', at: old },
    });
    expect(result.written).toContainEqual({ name: 'b', version: '1.3.0', tag: 'v1.3.0' });
  });

  it("should take the tag's version over a placeholder manifest version", async () => {
    write('package.json', { name: 'solo', version: '0.0.0-development' });
    const at = commit('chore: release', 'v4.2.0');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '4.2.0', at } });
  });

  it("should leave out a lone package whose manifest has an older release's version", async () => {
    write('package.json', { name: 'solo', version: '1.0.0' });
    commit('chore: release', 'v1.0.0');
    commit('chore: release', 'v1.1.0');

    const result = await init();

    expect(record()).toEqual({});
    expect(result.skipped).toEqual([
      { name: 'solo', reason: 'its latest tag, v1.1.0, has 1.1.0, but its manifest has 1.0.0' },
    ]);
  });

  it('should match a tag and manifest whose version has build metadata', async () => {
    write('package.json', { name: 'solo', version: '1.4.0+build.5' });
    const at = commit('chore: release', 'v1.4.0+build.5');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.4.0+build.5', at } });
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

  it("should read a tag template's shape, with the config's version prefix", async () => {
    monorepo(scoped);
    const at = commit('chore: release', 'release/a/v1.2.0', 'release/b/v2.0.0');

    const result = await init(`release/\${unscopedPackageName}/\${prefix}\${version}`);

    expect(result.source).toBe(`release/\${unscopedPackageName}/\${prefix}\${version}`);
    expect(record()).toEqual({
      'packages/a': { name: '@scope/a', version: '1.2.0', at },
      'packages/b': { name: '@scope/b', version: '2.0.0', at },
    });
  });

  it("should refuse a tag template with no ${version}, or a variable it can't fill in", async () => {
    write('package.json', { name: 'solo', version: '1.2.0' });
    commit('chore: release', 'v1.2.0');

    await expect(init('release')).rejects.toThrow('has no ${version}');
    await expect(init(`\${repo}-\${version}`)).rejects.toThrow("uses ${repo}, which init can't fill in");
  });

  it('should read tags in two shapes that give the same entries', async () => {
    write('package.json', { name: 'solo', version: '1.2.0' });
    const at = commit('chore: release', 'v1.2.0', '1.2.0');

    await init();

    expect(record()).toEqual({ '.': { name: 'solo', version: '1.2.0', at } });
  });

  it('should ask for a tag template when the tags have more than one shape', async () => {
    monorepo([{ dir: 'packages/a', name: 'a', version: '1.2.0' }]);
    commit('chore: release', 'v1.2.0', 'a@1.1.0');

    await expect(init()).rejects.toThrow("The repo's tags have more than one shape");
  });

  it("should list some of the repo's tags when none has a known shape", async () => {
    write('package.json', { name: 'solo', version: '1.2.0' });
    commit('chore: release', 'rel_1.2.0');

    const result = await init();

    expect(result.source).toBeUndefined();
    expect(result.skipped).toEqual([
      {
        name: 'solo',
        reason: "none of the repo's tags, such as rel_1.2.0, has a shape init knows, so pass --tag-template to name it",
      },
    ]);
    expect(record()).toEqual({});
  });

  it('should write an empty record for a repo with no release tags', async () => {
    monorepo(scoped);
    commit('chore: init');

    const result = await init();

    expect(record()).toEqual({});
    expect(result.skipped).toContainEqual({ name: '@scope/a', reason: 'the repo has no release tags' });
  });

  it('should skip a package with no tag in the shape the others have', async () => {
    monorepo(scoped);
    const at = commit('chore: release', '@scope/a@1.2.0');

    const result = await init();

    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
    expect(result.skipped).toEqual([{ name: '@scope/b', reason: 'it has no release tag reachable from HEAD' }]);
  });

  it('should refuse a shallow clone, whose tags miss earlier releases', async () => {
    write('package.json', { name: 'solo', version: '1.1.0' });
    commit('chore: release', 'v1.0.0');
    commit('chore: release', 'v1.1.0');
    const clone = join(repo, '..', `${basename(repo)}-shallow`);
    git(dirname(repo), 'clone', '-q', '--depth', '1', `file://${repo}`, clone);

    try {
      await expect(initVersionRecord({ cwd: clone })).rejects.toThrow('this is a shallow clone');
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it('should add only the missing entries on a re-run', async () => {
    monorepo([scoped[0]]);
    commit('chore: release', '@scope/a@1.2.0');
    const edited = { 'packages/a': { name: '@scope/a', version: '1.2.0', at: 'edited' } };
    write('releasekit.versions.json', edited);
    write('packages/c/package.json', { name: 'c', version: '0.3.0' });
    const at = commit('chore: release', 'c@0.3.0');

    const result = await init();

    expect(result.written).toEqual([{ name: 'c', version: '0.3.0', tag: 'c@0.3.0' }]);
    expect(record()).toEqual({ ...edited, 'packages/c': { name: 'c', version: '0.3.0', at } });

    expect(await init()).toMatchObject({ written: [], skipped: [] });
  });

  it("should add a package on a re-run where the recorded packages' tags changed shape", async () => {
    monorepo([scoped[0]]);
    commit('chore: release', '@scope/a@1.2.0');
    setVersions([
      { ...scoped[0], version: '1.3.0' },
      { dir: 'packages/c', name: 'c', version: '1.3.0' },
    ]);
    const recorded = { 'packages/a': { name: '@scope/a', version: '1.3.0', at: 'recorded' } };
    write('releasekit.versions.json', recorded);
    const at = commit('chore: release', 'v1.3.0');

    const result = await init();

    expect(result.source).toBe(`v\${version}`);
    expect(record()).toEqual({ ...recorded, 'packages/c': { name: 'c', version: '1.3.0', at } });
  });

  it("should say a package that joined since has no release tag, not that the repo's tags are unknown", async () => {
    monorepo([scoped[0]]);
    const at = commit('chore: release', '@scope/a@1.2.0');
    await init();
    write('packages/c/package.json', { name: 'c', version: '0.1.0' });
    commit('feat: add c');

    const result = await init();

    expect(result.skipped).toEqual([{ name: 'c', reason: 'it has no release tag reachable from HEAD' }]);
    expect(record()).toEqual({ 'packages/a': { name: '@scope/a', version: '1.2.0', at } });
  });

  const crate = (name: string) => `[package]\nname = "${name}"\nversion = "1.0.0"\n`;
  const pubspec = (name: string) => `name: ${name}\nversion: 1.0.0\n`;

  it.each<[string, Record<string, unknown>, string[]]>([
    [
      'an npm workspace',
      {
        'package.json': { name: 'root', version: '0.0.0', private: true, workspaces: ['packages/*'] },
        'package-lock.json': { lockfileVersion: 3 },
        'packages/a/package.json': { name: 'a', version: '1.0.0' },
      },
      ['packages/a'],
    ],
    ['a single npm package', { 'package.json': { name: 'solo', version: '1.0.0' } }, ['.']],
    [
      'a pnpm workspace with a ** glob',
      {
        'package.json': { name: 'root', version: '0.0.0', private: true },
        'pnpm-workspace.yaml': 'packages:\n  - "packages/**"\n',
        'packages/a/package.json': { name: 'a', version: '1.0.0' },
      },
      ['packages/a'],
    ],
    [
      'a Cargo workspace',
      { 'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n', 'crates/a/Cargo.toml': crate('a') },
      ['crates/a'],
    ],
    ['a single crate', { 'Cargo.toml': crate('solo') }, ['.']],
    ['a crate with no root manifest', { 'crates/a/Cargo.toml': crate('a') }, ['crates/a']],
    ['a single Dart package', { 'pubspec.yaml': pubspec('solo') }, ['.']],
    ['a Dart package with no pnpm-workspace.yaml', { 'packages/a/pubspec.yaml': pubspec('a') }, ['packages/a']],
  ])('should leave out a linked worktree inside %s', async (_case, files, keys) => {
    for (const [file, content] of Object.entries(files)) {
      write(file, content);
    }
    commit('chore: release', 'v1.0.0');
    git(repo, 'worktree', 'add', '-q', '--detach', '.claude/worktrees/x');

    await init();

    expect(Object.keys(record()).sort()).toEqual(keys);
  });
});
