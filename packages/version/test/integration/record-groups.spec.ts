/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { createPackageJson } from '../utils/package.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf-8' }).trim();

function createRepo(config: Record<string, unknown>, manifests: Record<string, string> = {}) {
  tempDir = createWorkspaceRepo('rk-record-groups-', {
    packages: { core: 'core', utils: 'utils', docs: 'docs' },
    version: '1.0.0',
    config: { versionPrefix: 'v', packageSpecificTags: true, sync: false, ...config },
  });
  for (const [name, version] of Object.entries(manifests)) {
    createPackageJson(join(tempDir, 'packages', name), name, version);
  }
  git('add', '-A');
  git('commit', '-qm', 'chore: set versions', '--allow-empty');
}

/** Commits the record on its own, since a commit that changes it counts towards no release. */
function commitRecord(record: Record<string, { version: string; at: string }>) {
  const entries = Object.fromEntries(
    Object.entries(record).map(([name, entry]) => [`packages/${name}`, { name, ...entry }]),
  );
  writeFileSync(join(tempDir, 'releasekit.versions.json'), JSON.stringify(entries));
  git('add', 'releasekit.versions.json');
  git('commit', '-qm', 'chore: edit the version record');
}

function change(name: string, type: string, message = `change ${name}`): string {
  writeFileSync(join(tempDir, 'packages', name, 'index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, type, message, undefined, false, [`packages/${name}`]);
  return git('rev-parse', 'HEAD');
}

function newVersions(output: ReturnType<typeof runVersionJson>): Record<string, string> {
  return Object.fromEntries(output.updates.filter((u) => !u.isRoot).map((u) => [u.packageName, u.newVersion]));
}

const entriesOf = (output: ReturnType<typeof runVersionJson>, name: string) =>
  output.changelogs.filter((c) => c.packageName === name).flatMap((c) => c.entries.map((e) => e.description));

describe('groups in the version record', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it.each(['fixed', 'linked'])('should catch a %s group member whose entry fell behind up to the group', (sync) => {
    createRepo({ groups: { lib: { packages: ['core', 'utils'], sync } } });
    const at = git('rev-parse', 'HEAD');
    commitRecord({ core: { version: '2.0.0', at }, utils: { version: '1.5.0', at } });
    change('core', 'fix');
    change('utils', 'fix');

    expect(newVersions(runVersionJson(tempDir))).toEqual({ core: '2.0.1', utils: '2.0.1' });
  });

  it('should start a group with no entries from its highest manifest version', () => {
    createRepo({ groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' } } }, { core: '1.2.0', utils: '3.0.0' });
    commitRecord({});
    change('core', 'fix');

    expect(newVersions(runVersionJson(tempDir))).toEqual({ core: '3.0.1', utils: '3.0.1' });
  });

  it("should release an independent group's changed members together when one is targeted", () => {
    createRepo({ groups: { lib: { packages: ['core', 'utils', 'docs'], sync: 'independent' } } });
    const at = git('rev-parse', 'HEAD');
    commitRecord({ core: { version: '1.0.0', at }, utils: { version: '1.0.0', at }, docs: { version: '1.0.0', at } });
    change('core', 'fix');
    change('utils', 'feat');

    const output = runVersionJson(tempDir, '--target core');

    expect(newVersions(output)).toEqual({ core: '1.0.1', utils: '1.1.0' });
    expect(output.tags).toEqual(['core@v1.0.1', 'utils@v1.1.0']);
  });

  it("should count a group member with no entry from the group's newest entry", () => {
    createRepo({ groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' } } });
    change('utils', 'feat', 'a feature before the release');
    commitRecord({ core: { version: '1.0.0', at: git('rev-parse', 'HEAD') } });
    change('utils', 'fix', 'a fix after the release');

    const output = runVersionJson(tempDir);

    expect(newVersions(output)).toEqual({ core: '1.0.1', utils: '1.0.1' });
    expect(entriesOf(output, 'utils')).toEqual(['a fix after the release']);
  });

  it('should count a sync release from its newest entry, anywhere in the repo', () => {
    createRepo({ sync: true });
    const olderAt = git('rev-parse', 'HEAD');
    change('core', 'feat', 'a feature before the newest release');
    commitRecord({
      core: { version: '1.0.0', at: olderAt },
      utils: { version: '1.0.0', at: git('rev-parse', 'HEAD') },
    });
    writeFileSync(join(tempDir, 'README.md'), '# repo\n');
    createConventionalCommit(tempDir, 'fix', 'a fix outside every package', undefined, false, ['README.md']);

    const output = runVersionJson(tempDir);

    expect(newVersions(output)).toEqual({ core: '1.0.1', utils: '1.0.1', docs: '1.0.1' });
    for (const name of ['core', 'utils', 'docs']) {
      expect(entriesOf(output, name)).toEqual(['a fix outside every package']);
    }
  });
});
