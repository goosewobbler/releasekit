/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVersionEngine, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit, rangeAfter } from '../utils/git.js';
import { createPackageJson } from '../utils/package.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

function createRepo(versions: Record<string, string>, config: Record<string, unknown>) {
  const names = Object.keys(versions);
  tempDir = createWorkspaceRepo('rk-group-mode-', {
    packages: Object.fromEntries(names.map((name) => [name, name])),
    config: {
      preset: 'angular',
      versionPrefix: 'v',
      sync: false,
      packageSpecificTags: true,
      tagTemplate: '${packageName}/v${version}',
      ...config,
    },
  });
  for (const [name, version] of Object.entries(versions)) {
    createPackageJson(join(tempDir, 'packages', name), name, version);
  }
  execFileSync('git', ['commit', '-qam', 'chore: set versions'], { cwd: tempDir });
  for (const [name, version] of Object.entries(versions)) {
    execFileSync('git', ['tag', `${name}/v${version}`], { cwd: tempDir });
  }
}

function change(name: string, type: string) {
  writeFileSync(join(tempDir, 'packages', name, 'index.js'), `// ${type}\n`);
  createConventionalCommit(tempDir, type, `change ${name}`, undefined, false, [`packages/${name}`]);
}

function newVersions(output: ReturnType<typeof runVersionJson>): Record<string, string> {
  return Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]));
}

describe('group mode', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it.each(['linked', 'fixed'])(
    'should release a %s group at its highest baseline bumped by its largest change, in one release commit',
    (sync) => {
      createRepo({ core: '2.3.0', utils: '2.5.0' }, { groups: { lib: { packages: ['core', 'utils'], sync } } });
      change('core', 'feat');
      change('utils', 'fix');

      const output = runVersionJson(tempDir);
      expect(newVersions(output)).toEqual({ core: '2.6.0', utils: '2.6.0' });
      expect(output.commitMessage).toBe('chore: release core, utils v2.6.0');
    },
  );

  it("should start each package's changelog at its own tag", () => {
    createRepo(
      { core: '2.3.0', utils: '2.5.0', docs: '1.0.0' },
      { groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' } } },
    );
    change('core', 'feat');
    change('utils', 'fix');
    change('docs', 'fix');

    const output = runVersionJson(tempDir);
    expect(
      Object.fromEntries(output.changelogs.map((c) => [c.packageName, [c.previousVersion, c.revisionRange]])),
    ).toEqual({
      core: ['core/v2.3.0', rangeAfter(tempDir, 'core/v2.3.0')],
      utils: ['utils/v2.5.0', rangeAfter(tempDir, 'utils/v2.5.0')],
      docs: ['docs/v1.0.0', rangeAfter(tempDir, 'docs/v1.0.0')],
    });
  });

  it.each([[['a']], [['a', 'b']]])(
    'should release a stable member with the linked group it graduates, asked for %j',
    (graduate) => {
      createRepo({ a: '1.0.3', b: '1.1.0-next.3' }, { groups: { lib: { packages: ['a', 'b'], sync: 'linked' } } });
      change('a', 'fix');
      change('b', 'fix');

      expect(newVersions(runVersionEngine(tempDir, { graduate }))).toEqual({ a: '1.1.0', b: '1.1.0' });
    },
  );

  it('should release only the targeted group', () => {
    createRepo(
      { core: '1.0.0', utils: '1.0.0', cli: '1.0.0', docs: '1.0.0' },
      { groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' }, app: { packages: ['cli'], sync: 'fixed' } } },
    );
    for (const name of ['core', 'cli', 'docs']) {
      change(name, 'fix');
    }

    expect(newVersions(runVersionJson(tempDir, '--target core'))).toEqual({ core: '1.0.1', utils: '1.0.1' });
  });

  it('should release only the target when sync: true overrides the groups', () => {
    createRepo(
      { core: '1.0.0', utils: '1.0.0', cli: '1.0.0' },
      { sync: true, groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' } } },
    );
    for (const name of ['core', 'utils', 'cli']) {
      change(name, 'fix');
    }

    const output = runVersionJson(tempDir, '--target cli');
    expect(newVersions({ ...output, updates: output.updates.filter((u) => !u.isRoot) })).toEqual({ cli: '1.0.1' });
  });

  it('should leave out a skipped ungrouped package', () => {
    createRepo(
      { core: '1.0.0', docs: '1.0.0' },
      { groups: { lib: { packages: ['core'], sync: 'fixed' } }, skip: ['docs'] },
    );
    change('core', 'fix');
    change('docs', 'fix');

    expect(newVersions(runVersionJson(tempDir))).toEqual({ core: '1.0.1' });
  });
});
