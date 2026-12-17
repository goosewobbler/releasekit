/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCliCommand, readVersionOutput, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { createPackageJson } from '../utils/package.js';
import { cleanupTempDir, symlinkNodeModules } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;
let cloneDir: string | undefined;

const git = (...args: string[]) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf-8' }).trim();

const readRecord = () => JSON.parse(readFileSync(join(tempDir, 'releasekit.versions.json'), 'utf-8'));

function writeRecord(record: Record<string, unknown>) {
  writeFileSync(join(tempDir, 'releasekit.versions.json'), JSON.stringify(record));
}

/** Commits a hand-written record on its own, as a commit that changes the record counts nothing, then a feature. */
function commitFeature(pkg: string) {
  git('add', '-A');
  if (git('diff', '--cached', '--name-only')) {
    git('commit', '-q', '-m', 'chore: edit the version record');
  }
  writeFileSync(join(tempDir, 'packages', pkg, 'index.js'), `// ${Date.now()}\n`);
  git('add', '-A');
  createConventionalCommit(tempDir, 'feat', `add a feature to ${pkg}`, undefined, false, ['.']);
}

function versions(output: ReturnType<typeof runVersionJson>): Record<string, string> {
  return Object.fromEntries(output.updates.map((u) => [u.packageName, u.newVersion]));
}

describe('the version record', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
    if (cloneDir) {
      cleanupTempDir(cloneDir);
      cloneDir = undefined;
    }
  });

  it('should be updated by a run without --json', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a', 'pkg-b': 'pkg-b' },
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
      tags: ['pkg-a@v0.1.0', 'pkg-b@v0.1.0'],
    });
    const recordedAt = git('rev-parse', 'HEAD');
    const existing = {
      'packages/pkg-a': { name: 'pkg-a', version: '0.1.0', at: recordedAt },
      'packages/pkg-b': { name: 'pkg-b', version: '0.1.0', at: recordedAt },
    };
    writeRecord(existing);
    commitFeature('pkg-a');
    const at = git('rev-parse', 'HEAD');

    const result = executeCliCommand('--config releasekit.config.json', tempDir, false);

    expect(result.status).toBe(0);
    expect(readRecord()).toEqual({
      ...existing,
      'packages/pkg-a': { name: 'pkg-a', version: '0.2.0', at },
    });
  });

  it('should write nothing to the record in a run that releases nothing', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a' },
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
    });
    writeFileSync(join(tempDir, 'releasekit.versions.json'), '{}');
    writeFileSync(join(tempDir, 'packages', 'pkg-a', 'index.js'), '// tidy\n');
    createConventionalCommit(tempDir, 'chore', 'tidy up', undefined, false, ['packages/pkg-a']);

    const result = executeCliCommand('--config releasekit.config.json', tempDir, false);

    expect(result.status).toBe(0);
    expect(readFileSync(join(tempDir, 'releasekit.versions.json'), 'utf-8')).toBe('{}');
  });

  it('should fail without a record, naming releasekit init, though the repo has release tags', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a' },
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
      tags: ['pkg-a@v0.1.0'],
    });
    commitFeature('pkg-a');

    const result = executeCliCommand('--config releasekit.config.json', tempDir, false, { adopt: false });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('This project has no releasekit.versions.json. Run releasekit init to write it');
    expect(existsSync(join(tempDir, 'releasekit.versions.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(tempDir, 'packages', 'pkg-a', 'package.json'), 'utf-8')).version).toBe('0.1.0');
  });

  it("should write nothing when a later package's first release overshoots its manifest", () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a', 'pkg-b': 'pkg-b' },
      version: '1.0.0',
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
    });
    const record = { 'packages/pkg-a': { name: 'pkg-a', version: '1.0.0', at: git('rev-parse', 'HEAD') } };
    writeRecord(record);
    commitFeature('pkg-a');

    const result = executeCliCommand('--config releasekit.config.json --stable --bump major', tempDir, false);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('First-release version overshoot: pkg-b');
    expect(JSON.parse(readFileSync(join(tempDir, 'packages', 'pkg-a', 'package.json'), 'utf-8')).version).toBe('1.0.0');
    expect(readRecord()).toEqual(record);
  });

  it('should release each package from its entry rather than its tag or manifest', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a', 'pkg-b': 'pkg-b' },
      config: { versionPrefix: 'v', sync: true },
      tags: ['v0.1.0'],
    });
    const at = git('rev-parse', 'HEAD');
    writeRecord({
      'packages/pkg-a': { name: 'pkg-a', version: '0.3.0', at },
      'packages/pkg-b': { name: 'pkg-b', version: '0.3.0', at },
    });
    commitFeature('pkg-a');

    expect(versions(runVersionJson(tempDir))).toEqual({ monorepo: '0.4.0', 'pkg-a': '0.4.0', 'pkg-b': '0.4.0' });
  });

  it("should start an async package with no entry from its manifest, not its own or the repo's latest tag", () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a', 'pkg-b': 'pkg-b' },
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
      tags: ['v2.0.0', 'pkg-b@v1.0.0'],
    });
    writeRecord({ 'packages/pkg-a': { name: 'pkg-a', version: '0.1.0', at: git('rev-parse', 'HEAD') } });
    commitFeature('pkg-b');

    expect(versions(runVersionJson(tempDir))).toEqual({ 'pkg-b': '0.2.0' });
  });

  it("should start a fixed group member with no entry from the group's version", () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { core: 'core', utils: 'utils' },
      config: { versionPrefix: 'v', sync: false, groups: { lib: { packages: ['core', 'utils'], sync: 'fixed' } } },
    });
    createPackageJson(join(tempDir, 'packages', 'utils'), 'utils', '5.0.0');
    writeRecord({ 'packages/core': { name: 'core', version: '1.0.0', at: git('rev-parse', 'HEAD') } });
    commitFeature('core');

    const output = runVersionJson(tempDir);

    expect(versions(output)).toEqual({ core: '1.1.0', utils: '1.1.0' });
    expect(Object.fromEntries(output.updates.map((u) => [u.packageName, u.action]))).toEqual({
      core: 'bumped',
      utils: 'first-release',
    });
    expect(output.changelogs.find((c) => c.packageName === 'utils')?.previousVersion).toBeNull();
  });

  it('should fail in a shallow clone', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a' },
      config: { versionPrefix: 'v', sync: false },
      tags: ['pkg-a@v0.1.0'],
    });
    commitFeature('pkg-a');
    cloneDir = mkdtempSync(join(tmpdir(), 'rk-version-record-shallow-'));
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${tempDir}`, cloneDir]);
    symlinkNodeModules(cloneDir);

    const result = executeCliCommand('--json', cloneDir, true, { adopt: false });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('this is a shallow clone');
  });

  it("should fail when an entry's commit isn't in the history of HEAD", () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a' },
      config: { versionPrefix: 'v', sync: false },
    });
    git('checkout', '-qb', 'maintenance');
    createConventionalCommit(tempDir, 'fix', 'a maintenance fix');
    const elsewhere = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-');
    writeRecord({ 'packages/pkg-a': { name: 'pkg-a', version: '0.2.0', at: elsewhere } });
    commitFeature('pkg-a');

    const result = executeCliCommand('--json', tempDir);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`pkg-a (packages/pkg-a) at ${elsewhere}`);
  });

  it('should move an entry whose package moved to its new path', () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a' },
      config: { versionPrefix: 'v', sync: false },
    });
    writeRecord({ 'packages/old-a': { name: 'pkg-a', version: '0.3.0', at: git('rev-parse', 'HEAD') } });
    commitFeature('pkg-a');
    const at = git('rev-parse', 'HEAD');

    const result = executeCliCommand('--config releasekit.config.json', tempDir, false);

    expect(result.status).toBe(0);
    expect(readRecord()).toEqual({ 'packages/pkg-a': { name: 'pkg-a', version: '0.4.0', at } });
  });

  it("should remove, with a warning, an entry whose package is gone, and keep an excluded package's entry", () => {
    tempDir = createWorkspaceRepo('rk-version-record-', {
      packages: { 'pkg-a': 'pkg-a', 'pkg-b': 'pkg-b' },
      config: { versionPrefix: 'v', sync: false, skip: ['pkg-b'] },
    });
    const recordedAt = git('rev-parse', 'HEAD');
    const kept = { name: 'pkg-b', version: '0.1.0', at: recordedAt };
    writeRecord({
      'packages/gone': { name: 'gone', version: '1.0.0', at: recordedAt },
      'packages/pkg-b': kept,
    });
    commitFeature('pkg-a');
    commitFeature('pkg-b');
    const at = git('rev-parse', 'HEAD');

    const result = executeCliCommand('--config releasekit.config.json', tempDir, false);

    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('Removing gone (packages/gone) from releasekit.versions.json');
    expect(readRecord()).toEqual({
      'packages/pkg-a': { name: 'pkg-a', version: '0.2.0', at },
      'packages/pkg-b': kept,
    });
  });
});

describe('ranges from the record', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  function createRepo() {
    tempDir = createWorkspaceRepo('rk-record-ranges-', {
      packages: { 'pkg-a': 'pkg-a' },
      version: '1.0.0',
      config: { versionPrefix: 'v', sync: false, packageSpecificTags: true },
    });
  }

  function commitTo(type: string, message: string): string {
    writeFileSync(join(tempDir, 'packages', 'pkg-a', 'index.js'), `// ${message}\n`);
    createConventionalCommit(tempDir, type, message, undefined, false, ['packages/pkg-a']);
    return git('rev-parse', 'HEAD');
  }

  function recordRelease(entry: Record<string, unknown>) {
    writeRecord({ 'packages/pkg-a': { name: 'pkg-a', ...entry } });
    git('add', 'releasekit.versions.json');
    git('commit', '-qm', 'chore: edit the version record');
  }

  /** Releases for real and squash-merges the result, as a standing PR does. */
  function releaseAndCommit(args = '') {
    expect(executeCliCommand(`--config releasekit.config.json ${args}`.trim(), tempDir, false).status).toBe(0);
    git('add', '-A');
    git('commit', '-qm', 'chore: release (#7)');
  }

  const entriesOf = (output: ReturnType<typeof runVersionJson>) =>
    output.changelogs.flatMap((c) => c.entries.map((e) => e.description));

  it("should count only the commits after its entry's commit, and none that change the record", () => {
    createRepo();
    commitTo('feat', 'a feature before the release');
    const at = git('rev-parse', 'HEAD');
    git('tag', 'pkg-a@v1.0.0');
    commitTo('fix', 'a fix after the release');
    writeFileSync(join(tempDir, 'packages', 'pkg-a', 'index.js'), '// squashed into a record edit\n');
    writeRecord({ 'packages/pkg-a': { name: 'pkg-a', version: '1.0.0', at } });
    git('add', '-A');
    git('commit', '-qm', 'feat: a feature squashed into a record edit');

    const result = executeCliCommand('--json', tempDir);
    const output = readVersionOutput(result.stdout);

    expect(versions(output)).toEqual({ 'pkg-a': '1.0.1' });
    expect(entriesOf(output)).toEqual(['a fix after the release']);
    expect(result.stderr).toContain(
      '"feat: a feature squashed into a record edit" changes releasekit.versions.json, so none of its changes count',
    );
    expect(output.changelogs[0]).toMatchObject({ revisionRange: `${at}..HEAD`, previousVersion: 'pkg-a@v1.0.0' });
  });

  it('should warn about a record edit squashed with project-wide changes alone', () => {
    createRepo();
    const at = commitTo('feat', 'a feature before the release');
    git('tag', 'pkg-a@v1.0.0');
    commitTo('fix', 'a fix after the release');
    mkdirSync(join(tempDir, '.github'), { recursive: true });
    writeFileSync(join(tempDir, '.github', 'ci.yml'), 'on: push\n');
    writeRecord({ 'packages/pkg-a': { name: 'pkg-a', version: '1.0.0', at } });
    git('add', '-A');
    git('commit', '-qm', 'ci: a workflow squashed into a record edit');

    const result = executeCliCommand('--json', tempDir);

    expect(readVersionOutput(result.stdout).sharedEntries ?? []).toEqual([]);
    expect(result.stderr).toContain(
      '"ci: a workflow squashed into a record edit" changes releasekit.versions.json, so none of its changes count',
    );
  });

  it.each([
    ['from its last stable release', true],
    ['from its whole history when it has never had a stable release', false],
  ])('should count a graduation %s', (_case, hasStable) => {
    createRepo();
    const stableAt = commitTo('feat', 'an early feature');
    git('tag', 'pkg-a@v1.0.0');
    const prereleaseAt = commitTo('feat', 'a feature for the prerelease');
    git('tag', 'pkg-a@v1.1.0-next.0');
    commitTo('fix', 'a fix since the prerelease');
    recordRelease({
      version: '1.1.0-next.0',
      at: prereleaseAt,
      ...(hasStable ? { lastStable: { version: '1.0.0', at: stableAt } } : {}),
    });

    const output = runVersionJson(tempDir, '--stable');

    expect(versions(output)).toEqual({ 'pkg-a': '1.1.0' });
    expect(entriesOf(output)).toEqual(
      expect.arrayContaining(['a fix since the prerelease', 'a feature for the prerelease']),
    );
    expect(entriesOf(output).includes('an early feature')).toBe(!hasStable);
    expect(output.changelogs[0]?.previousVersion).toBe(hasStable ? 'pkg-a@v1.0.0' : 'pkg-a@v1.1.0-next.0');
  });

  it('should count the commits after a squash-merged release, not the release itself', () => {
    createRepo();
    commitTo('feat', 'a feature');
    releaseAndCommit();
    commitTo('fix', 'a later fix');

    const output = runVersionJson(tempDir);

    expect(versions(output)).toEqual({ 'pkg-a': '1.1.1' });
    expect(entriesOf(output)).toEqual(['a later fix']);
  });

  it.each([
    ['merge', () => git('merge', '--no-ff', '-q', '-m', 'chore: release pkg-a v1.1.0 (#7)', 'release/next')],
    ['rebase', () => git('cherry-pick', 'release/next')],
  ])('should count the commits after a %s-merged release, not its prep or merge commits', (_mode, land) => {
    createRepo();
    commitTo('feat', 'a feature');
    git('checkout', '-qb', 'release/next');
    releaseAndCommit();
    git('checkout', '-q', '-');
    land();
    commitTo('fix', 'a later fix');

    const result = executeCliCommand('--json', tempDir);
    const output = readVersionOutput(result.stdout);

    expect(versions(output)).toEqual({ 'pkg-a': '1.1.1' });
    expect(entriesOf(output)).toEqual(['a later fix']);
    expect(result.stderr).not.toContain('changes releasekit.versions.json');
    expect(result.stderr).not.toContain('is a merge commit');
  });

  it("should graduate from the series' commits, not its prereleases' release commits", () => {
    createRepo();
    recordRelease({ version: '1.0.0', at: git('rev-parse', 'HEAD') });
    commitTo('feat', 'a feature');
    releaseAndCommit('--prerelease next');
    commitTo('fix', 'a fix');
    releaseAndCommit('--prerelease next');

    const result = executeCliCommand('--json --stable', tempDir);
    const output = readVersionOutput(result.stdout);

    expect(versions(output)).toEqual({ 'pkg-a': '1.1.0' });
    expect(entriesOf(output).sort()).toEqual(['a feature', 'a fix']);
    expect(result.stderr).not.toContain('changes releasekit.versions.json');
    expect(result.stderr).not.toContain('is a merge commit');
  });

  it("should count a commit that only changes a package's manifest", () => {
    createRepo();
    recordRelease({ version: '1.0.0', at: git('rev-parse', 'HEAD') });
    writeFileSync(
      join(tempDir, 'packages', 'pkg-a', 'package.json'),
      JSON.stringify({ name: 'pkg-a', version: '1.0.0', dependencies: { semver: '^7.0.0' } }),
    );
    createConventionalCommit(tempDir, 'feat', 'depend on semver', undefined, false, ['packages/pkg-a']);

    expect(versions(runVersionJson(tempDir))).toEqual({ 'pkg-a': '1.1.0' });
  });

  it('should compute a reverted release again', () => {
    createRepo();
    commitTo('feat', 'a feature');
    releaseAndCommit();
    git('revert', '--no-edit', 'HEAD');

    const output = runVersionJson(tempDir);

    expect(versions(output)).toEqual({ 'pkg-a': '1.1.0' });
    expect(entriesOf(output)).toContain('a feature');
  });

  it('should warn about a merge commit whose conventional title its merged commits lack', () => {
    createRepo();
    recordRelease({ version: '1.0.0', at: git('rev-parse', 'HEAD') });
    git('checkout', '-qb', 'topic');
    commitTo('chore', 'tidy up');
    git('commit', '--amend', '-qm', 'wip');
    git('checkout', '-q', '-');
    git('merge', '--no-ff', '-q', '-m', 'feat: add a topic (#12)', 'topic');

    const result = executeCliCommand('--json', tempDir);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('"feat: add a topic (#12)" is a merge commit');
  });
});
