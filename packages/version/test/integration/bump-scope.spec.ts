/**
 * Runs the built CLI against a temp git repo, so the bump goes through the real conventional-commits presets.
 * Requires `pnpm build` in @releasekit/version first.
 */

import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCliCommand, runVersionEngine, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { createPackageJson } from '../utils/package.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

interface RepoOptions {
  workspaceDir?: string;
  sync?: boolean;
  workspaceGlobs?: string[];
  packages?: string[];
  version?: Record<string, unknown>;
}

function createRepo({
  workspaceDir = '.',
  sync = false,
  workspaceGlobs,
  packages = ['pkg-a', 'pkg-b'],
  version = {},
}: RepoOptions = {}) {
  const packageSpecificTags = version.packageSpecificTags ?? !sync;
  tempDir = createWorkspaceRepo('rk-bump-scope-', {
    packages: Object.fromEntries(packages.map((pkg) => [pkg, basename(pkg)])),
    version: '1.0.0',
    config: {
      preset: 'conventionalcommits',
      sync,
      versionPrefix: 'v',
      packageSpecificTags,
      tagTemplate: packageSpecificTags ? '${packageName}@v${version}' : '${prefix}${version}',
      ...version,
    },
    workspaceGlobs,
    workspaceDir,
    tags: packageSpecificTags ? packages.map((pkg) => `${basename(pkg)}@v1.0.0`) : ['v1.0.0'],
  });
}

function commitTo(dir: string, type: string, message: string, breaking = false) {
  writeFileSync(join(tempDir, dir, 'index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, type, message, undefined, breaking, [dir]);
}

function newVersions(workspaceDir = '.', args = ''): Record<string, string | undefined> {
  return Object.fromEntries(
    runVersionJson(join(tempDir, workspaceDir), args).updates.map((u) => [u.packageName, u.newVersion]),
  );
}

describe('bump scope', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("should bump each package from its own commits, not another package's", () => {
    createRepo();
    commitTo('packages/pkg-a', 'feat', 'drop the old API', true);
    commitTo('packages/pkg-b', 'fix', 'correct a typo');

    const versions = newVersions();

    expect(versions['pkg-a']).toBe('2.0.0');
    expect(versions['pkg-b']).toBe('1.0.1');
  });

  it("should release a package with no tag of its own from its whole history, though another package's later tag is reachable", () => {
    createRepo();
    execSync('git tag -d pkg-b@v1.0.0', { cwd: tempDir });
    commitTo('packages/pkg-b', 'feat', 'add a feature');
    execSync('git tag pkg-a@v1.1.0', { cwd: tempDir });

    expect(newVersions()).toEqual({ 'pkg-b': '1.1.0' });
  });

  it('should not bump a package with no commits in the range a PR preview reads, under the angular preset', () => {
    createRepo({ version: { preset: 'angular' } });
    commitTo('packages/pkg-a', 'fix', 'an earlier fix');
    const base = execSync('git rev-parse HEAD', { cwd: tempDir, encoding: 'utf8' }).trim();
    commitTo('packages/pkg-b', 'fix', 'the PR fix');

    const output = runVersionEngine(tempDir, { baseRef: base });

    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({ 'pkg-b': '1.0.1' });
  });

  it("should fail a run whose base commit isn't in the checkout before it bumps a manifest", () => {
    createRepo();
    commitTo('packages/pkg-a', 'fix', 'a fix');
    const missing = '0123456789abcdef0123456789abcdef01234567';

    expect(() => runVersionEngine(tempDir, { baseRef: missing, bump: 'minor', dryRun: false })).toThrow(
      `Couldn't read the commits of pkg-a (${missing}..HEAD)`,
    );
    expect(JSON.parse(readFileSync(join(tempDir, 'packages/pkg-a/package.json'), 'utf8')).version).toBe('1.0.0');
  });

  it('should not bump for commits that revert each other, under the angular preset', () => {
    createRepo({ version: { preset: 'angular' } });
    commitTo('packages/pkg-a', 'feat', 'add a feature');
    execSync('git revert --no-edit HEAD', { cwd: tempDir });

    expect(newVersions()).toEqual({});
  });

  it('should bump synced packages from every commit in the repo', () => {
    createRepo({ sync: true });
    commitTo('packages/pkg-a', 'feat', 'drop the old API', true);
    commitTo('packages/pkg-b', 'fix', 'correct a typo');

    const versions = newVersions();

    expect(versions['pkg-a']).toBe('2.0.0');
    expect(versions['pkg-b']).toBe('2.0.0');
  });

  it.each([false, true])(
    'should list commits from every package in a synced release with a mainPackage (packageSpecificTags: %s)',
    (packageSpecificTags) => {
      createRepo({ sync: true, packages: ['core', 'cli'], version: { mainPackage: 'core', packageSpecificTags } });
      commitTo('packages/cli', 'feat', 'drop the old CLI flags', true);
      commitTo('packages/core', 'fix', 'correct a typo');

      const output = runVersionJson(tempDir);

      expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({
        monorepo: '2.0.0',
        core: '2.0.0',
        cli: '2.0.0',
      });
      expect(output.changelogs.length).toBe(packageSpecificTags ? 2 : 1);
      for (const changelog of output.changelogs) {
        expect(changelog.entries).toEqual([
          expect.objectContaining({ type: 'fixed', description: 'correct a typo' }),
          expect.objectContaining({ type: 'added', description: 'drop the old CLI flags', breaking: true }),
        ]);
      }
    },
  );

  it('should bump a package from commits to a crate it versions through cargo.paths', () => {
    createRepo({ packages: ['app'], version: { cargo: { paths: ['../../crates/app'] } } });
    mkdirSync(join(tempDir, 'crates', 'app'), { recursive: true });
    // publish = false, so discovery doesn't release the crate as a package of its own.
    writeFileSync(
      join(tempDir, 'crates', 'app', 'Cargo.toml'),
      '[package]\nname = "app"\nversion = "1.0.0"\npublish = false\n',
    );
    execSync('git add crates && git commit -m "chore: add crate"', { cwd: tempDir });
    execSync('git tag -f app@v1.0.0', { cwd: tempDir });
    commitTo('crates/app', 'feat', 'drop the old crate API', true);

    expect(newVersions().app).toBe('2.0.0');
  });

  it('should list only commits outside every package and the crates they version as project-wide', () => {
    createRepo({ packages: ['app', 'other'], version: { cargo: { paths: ['../../crates/app'] } } });
    mkdirSync(join(tempDir, 'crates', 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'crates', 'app', 'Cargo.toml'),
      '[package]\nname = "app"\nversion = "1.0.0"\npublish = false\n',
    );
    execSync(
      'git add crates && git commit -qm "chore: add crate" && git tag -f app@v1.0.0 && git tag -f other@v1.0.0',
      {
        cwd: tempDir,
      },
    );
    commitTo('packages/app', 'fix', 'app fix');
    commitTo('crates/app', 'fix', 'crate fix');
    commitTo('.', 'docs', 'readme');

    const output = runVersionJson(tempDir);

    expect(output.sharedEntries?.map((e) => e.description)).toEqual(['readme']);
  });

  it('should list commits to a shared package as project-wide', () => {
    createRepo({ packages: ['app', 'core'], version: { sharedPackages: ['core'] } });
    commitTo('packages/app', 'fix', 'app fix');
    commitTo('packages/core', 'fix', 'core fix');

    expect(runVersionJson(tempDir).sharedEntries?.map((e) => e.description)).toEqual(['core fix']);
  });

  it('should still list project-wide commits when a package versions a crate at the repository root', () => {
    createRepo({ packages: ['app', 'other'], version: { cargo: { paths: ['../..'] } } });
    writeFileSync(join(tempDir, 'Cargo.toml'), '[package]\nname = "app"\nversion = "1.0.0"\npublish = false\n');
    execSync(
      'git add Cargo.toml && git commit -qm "chore: add crate" && git tag -f app@v1.0.0 && git tag -f other@v1.0.0',
      {
        cwd: tempDir,
      },
    );
    commitTo('packages/app', 'fix', 'app fix');
    commitTo('.', 'docs', 'readme');

    expect(runVersionJson(tempDir).sharedEntries?.map((e) => e.description)).toEqual(['readme']);
  });

  it("should not bump a package from a nested package's commits", () => {
    createRepo({ workspaceGlobs: ['packages/*', 'packages/*/plugin'], packages: ['host', 'host/plugin'] });
    commitTo('packages/host/plugin', 'feat', 'drop the old plugin API', true);
    commitTo('packages/host', 'fix', 'correct a typo');

    const versions = newVersions();

    expect(versions.plugin).toBe('2.0.0');
    expect(versions.host).toBe('1.0.1');
  });

  it('should not release a synced workspace for a commit elsewhere in the repository', () => {
    createRepo({ workspaceDir: 'js', sync: true });
    mkdirSync(join(tempDir, 'docs'));
    commitTo('docs', 'feat', 'document the API');

    expect(newVersions('js')).toEqual({});
  });

  it('should bump a single released package from commits to a nested package it bundles', () => {
    createRepo({ workspaceGlobs: ['packages/*', 'packages/*/plugin'], packages: ['host', 'host/plugin'] });
    // Private, so `host` is the only package released and the single-package strategy runs.
    writeFileSync(
      join(tempDir, 'packages', 'host', 'plugin', 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0', private: true }),
    );
    execSync('git commit -qam "chore: make plugin private" && git tag -f host@v1.0.0', { cwd: tempDir });
    commitTo('packages/host/plugin', 'feat', 'drop the old plugin API', true);

    expect(newVersions()).toEqual({ host: '2.0.0' });
  });

  it('should not bump a targeted package from a nested package that releases on its own', () => {
    createRepo({ workspaceGlobs: ['packages/*', 'packages/*/plugin'], packages: ['host', 'host/plugin'] });
    commitTo('packages/host/plugin', 'feat', 'drop the old plugin API', true);
    commitTo('packages/host', 'fix', 'correct a typo');

    expect(newVersions('.', '--target host')).toEqual({ host: '1.0.1' });
  });

  it('should fail before writing any version when a cargo.paths entry leaves the repository', () => {
    createRepo({ packages: ['app'], version: { cargo: { paths: ['../../..'] } } });
    commitTo('packages/app', 'fix', 'correct a typo');

    const result = executeCliCommand('--json', tempDir, false);

    expect(result.status).not.toBe(0);
    expect(execSync('git status --porcelain --untracked-files=no', { cwd: tempDir, encoding: 'utf-8' })).toBe('');
  });

  it('should release despite a cargo.paths entry that leaves the repository for a package that is not releasing', () => {
    createRepo({
      workspaceGlobs: ['packages/*', 'tools'],
      packages: ['app'],
      version: { cargo: { paths: ['../../crates/app'] } },
    });
    mkdirSync(join(tempDir, 'tools'));
    createPackageJson(join(tempDir, 'tools'), 'tools', '1.0.0');
    execSync('git add tools && git commit -qm "chore: add tools" && git tag tools@v1.0.0 && git tag -f app@v1.0.0', {
      cwd: tempDir,
    });
    commitTo('packages/app', 'fix', 'correct a typo');

    expect(newVersions()).toEqual({ app: '1.0.1' });
  });

  it('should bump a package from nested packages outside version.packages', () => {
    createRepo({
      workspaceGlobs: ['packages/*', 'packages/*/plugin'],
      packages: ['host', 'host/plugin'],
      version: { packages: ['host'] },
    });
    commitTo('packages/host/plugin', 'feat', 'drop the old plugin API', true);

    expect(newVersions()).toEqual({ host: '2.0.0' });
  });

  it('should fail rather than skip a package whose only change is in a crate next to a bad paths entry', () => {
    createRepo({ packages: ['app'], version: { cargo: { paths: ['../../crates/app', '../../..'] } } });
    mkdirSync(join(tempDir, 'crates', 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'crates', 'app', 'Cargo.toml'),
      '[package]\nname = "app"\nversion = "1.0.0"\npublish = false\n',
    );
    execSync('git add crates && git commit -qm "chore: add crate" && git tag -f app@v1.0.0', { cwd: tempDir });
    commitTo('crates/app', 'fix', 'correct the crate');

    const result = executeCliCommand('--json', tempDir, false);

    expect(result.status).not.toBe(0);
    expect(execSync('git status --porcelain --untracked-files=no', { cwd: tempDir, encoding: 'utf-8' })).toBe('');
  });

  it('should release despite a malformed Cargo.toml in a package that is not releasing', () => {
    createRepo({ packages: ['app', 'broken'] });
    writeFileSync(join(tempDir, 'packages', 'broken', 'Cargo.toml'), '[package\n');
    execSync(
      'git add packages && git commit -qm "chore: break a manifest" && git tag -f app@v1.0.0 && git tag -f broken@v1.0.0',
      {
        cwd: tempDir,
      },
    );
    commitTo('packages/app', 'fix', 'correct a typo');

    expect(newVersions()).toEqual({ app: '1.0.1' });
    const targeted = runVersionJson(tempDir, '--target app --include-prerequisites');
    expect(targeted.updates.map((u) => [u.packageName, u.newVersion])).toEqual([['app', '1.0.1']]);
  });

  it('should leave a changed package in version.skip out of the release', () => {
    createRepo({ version: { skip: ['pkg-b'] } });
    commitTo('packages/pkg-a', 'feat', 'add a flag');
    commitTo('packages/pkg-b', 'fix', 'correct a typo');

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion])).toEqual([['pkg-a', '1.1.0']]);
    expect(output.tags).toEqual(['pkg-a@v1.1.0']);
  });
});
