/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCliCommand, readVersionOutput, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

function createRepo(config: Record<string, unknown> = {}, names = ['app', 'lib', 'util']) {
  tempDir = createWorkspaceRepo('rk-prerequisites-', {
    packages: Object.fromEntries(names.map((name) => [name, name])),
    version: '1.0.0',
    config: {
      preset: 'conventionalcommits',
      sync: false,
      versionPrefix: 'v',
      packageSpecificTags: true,
      tagTemplate: '${packageName}@v${version}',
      ...config,
    },
    tags: names.map((name) => `${name}@v1.0.0`),
  });
}

function addDependencies(dependencies: Record<string, string[]> = { app: ['lib', 'util'] }) {
  for (const [name, deps] of Object.entries(dependencies)) {
    writeFileSync(
      join(tempDir, 'packages', name, 'package.json'),
      JSON.stringify({
        name,
        version: '1.0.0',
        dependencies: Object.fromEntries(deps.map((dep) => [dep, 'workspace:*'])),
      }),
    );
  }
  createConventionalCommit(tempDir, 'chore', 'add workspace dependencies', undefined, false, ['packages']);
}

function commitTo(name: string, type: string, message: string) {
  writeFileSync(join(tempDir, 'packages', name, 'index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, type, message, undefined, false, [`packages/${name}`]);
}

describe('--include-prerequisites', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should leave out a prerequisite with no commits since its recorded release', () => {
    createRepo();
    addDependencies();
    commitTo('lib', 'fix', 'correct a typo');
    const at = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf8' }).trim();
    const record = Object.fromEntries(
      ['app', 'lib', 'util'].map((name) => [`packages/${name}`, { name, version: '1.0.0', at }]),
    );
    writeFileSync(join(tempDir, 'releasekit.versions.json'), JSON.stringify(record));
    execFileSync('git', ['add', '-A'], { cwd: tempDir });
    execFileSync('git', ['commit', '-qm', 'chore: release lib'], { cwd: tempDir });
    commitTo('app', 'feat', 'add a command');

    const result = executeCliCommand('--json --target app --include-prerequisites', tempDir);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Prerequisites: releasing 1 package(s)');
  });

  it.each([
    ['async', {}],
    ['group', { groups: { apps: { packages: ['app'], sync: 'fixed' } } }],
  ])('should release the targets and their changed prerequisites in %s mode', (_mode, config) => {
    createRepo(config);
    addDependencies();
    commitTo('app', 'feat', 'add a command');
    commitTo('lib', 'fix', 'correct a typo');

    const output = runVersionJson(tempDir, '--target app --include-prerequisites');

    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({
      app: '1.1.0',
      lib: '1.0.1',
    });
  });

  it("should release the changed dependencies of a prerequisite's group-mates", () => {
    createRepo(
      {
        groups: {
          apps: { packages: ['app'], sync: 'fixed' },
          libs: { packages: ['lib', 'util'], sync: 'fixed' },
        },
      },
      ['app', 'lib', 'util', 'base'],
    );
    addDependencies({ app: ['lib'], util: ['base'] });
    commitTo('app', 'feat', 'add a command');
    commitTo('lib', 'fix', 'correct a typo');
    commitTo('base', 'fix', 'correct another typo');

    const result = executeCliCommand('--json --target app --include-prerequisites', tempDir);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Prerequisites: releasing 4 package(s)');
    const output = readVersionOutput(result.stdout);
    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({
      app: '1.1.0',
      lib: '1.0.1',
      util: '1.0.1',
      base: '1.0.1',
    });
    expect(output.updates.find((u) => u.packageName === 'base')).toMatchObject({
      role: 'prerequisite',
      prerequisiteOf: ['app'],
    });
  });

  it.each([
    ['ungrouped', {}],
    ['grouped', { core: { packages: ['base', 'core'], sync: 'fixed' } }],
  ])('should merge targets that share a %s prerequisite through a group-mate', (_kind, groups) => {
    createRepo({ groups: { libs: { packages: ['lib', 'util'], sync: 'fixed' }, ...groups } }, [
      'appA',
      'appB',
      'lib',
      'util',
      'base',
      'core',
    ]);
    addDependencies({ appA: ['base'], appB: ['lib'], util: ['base'] });
    commitTo('appA', 'feat', 'add the first command');
    commitTo('appB', 'feat', 'add the second command');
    commitTo('lib', 'fix', 'correct a typo');
    commitTo('base', 'fix', 'correct another typo');

    const output = runVersionJson(tempDir, '--target appA,appB --include-prerequisites');

    expect(output.updates.find((u) => u.packageName === 'base')).toMatchObject({
      role: 'prerequisite',
      prerequisiteOf: ['appA', 'appB'],
    });
  });

  it("should not walk an independent prerequisite's group-mate that does not release", () => {
    createRepo(
      {
        groups: {
          apps: { packages: ['app'], sync: 'fixed' },
          libs: { packages: ['lib', 'util'], sync: 'independent' },
        },
      },
      ['app', 'lib', 'util', 'base'],
    );
    addDependencies({ app: ['lib'], util: ['base'] });
    commitTo('app', 'feat', 'add a command');
    commitTo('lib', 'fix', 'correct a typo');
    commitTo('util', 'chore', 'update documentation');
    commitTo('base', 'fix', 'correct another typo');

    const output = runVersionJson(tempDir, '--target app --include-prerequisites');

    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({
      app: '1.1.0',
      lib: '1.0.1',
    });
  });

  it('should leave a grouped prerequisite on its prerelease line when the target graduates', () => {
    createRepo({
      groups: {
        apps: { packages: ['app'], sync: 'fixed' },
        libs: { packages: ['lib', 'util'], sync: 'fixed' },
      },
    });
    writeFileSync(
      join(tempDir, 'packages', 'app', 'package.json'),
      JSON.stringify({
        name: 'app',
        version: '1.1.0-next.0',
        dependencies: { lib: 'workspace:*', util: 'workspace:*' },
      }),
    );
    for (const name of ['lib', 'util']) {
      writeFileSync(join(tempDir, 'packages', name, 'package.json'), JSON.stringify({ name, version: '1.1.0-next.0' }));
    }
    createConventionalCommit(tempDir, 'chore', 'release 1.1.0-next.0', undefined, false, ['packages']);
    for (const name of ['app', 'lib', 'util']) {
      execFileSync('git', ['tag', `${name}@v1.1.0-next.0`], { cwd: tempDir });
    }
    commitTo('app', 'feat', 'add a command');
    commitTo('lib', 'fix', 'correct a typo');

    const output = runVersionJson(tempDir, '--target app --include-prerequisites --stable');

    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]))).toEqual({
      app: '1.1.0',
      lib: '1.1.0-next.1',
      util: '1.1.0-next.1',
    });
  });

  it.each([
    ['async', {}],
    ['sync', { sync: true }],
  ])('should fail instead of releasing everything when the target matches no package in %s mode', (_mode, config) => {
    createRepo(config);
    addDependencies();
    commitTo('app', 'feat', 'add a command');
    commitTo('lib', 'fix', 'correct a typo');

    const result = executeCliCommand('--json --target ap --include-prerequisites', tempDir);

    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout).errors).toMatchObject([{ message: 'No packages found in workspace' }]);
  });
});
