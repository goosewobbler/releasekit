/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync, execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

function commitChange(type: string, message: string, breaking = false) {
  writeFileSync(join(tempDir, 'packages/core/index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, type, message, undefined, breaking, ['packages/core']);
}

function revertHead() {
  execSync('git revert --no-edit HEAD', { cwd: tempDir });
}

describe('reverted commits', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should leave a commit reverted in the same release, and its revert, out of the changelog', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('fix', 'handle empty input');
    commitChange('feat', 'drop Node 18', true);
    revertHead();

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('1.4.3');
    const entries = output.changelogs.flatMap((c) => c.entries);
    expect(entries.map((e) => e.description)).toEqual(['handle empty input']);
  });

  // Git 2.43+ titles the second revert `Reapply "feat!: drop Node 18 (#12)"`. Each revert toggles the one before it.
  const fix = { description: 'handle empty input' };
  const breakingFeat = { description: 'drop Node 18', breaking: true, prNumber: '#12' };
  it.each([
    { reverts: 2, version: '2.0.0', entries: [breakingFeat, fix] },
    { reverts: 3, version: '1.4.3', entries: [fix] },
    { reverts: 4, version: '2.0.0', entries: [breakingFeat, fix] },
  ])(
    'should resolve a commit reverted $reverts times in the same release by the last revert',
    ({ reverts, version, entries }) => {
      tempDir = createWorkspaceRepo('rk-reverts-', {
        packages: { core: '@test/core' },
        version: '1.4.2',
        config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
        tags: ['v1.4.2'],
      });
      commitChange('fix', 'handle empty input');
      commitChange('feat', 'drop Node 18 (#12)', true);
      for (let i = 0; i < reverts; i++) {
        revertHead();
      }

      const output = runVersionJson(tempDir);
      expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe(version);
      expect(output.changelogs.flatMap((c) => c.entries)).toMatchObject(entries);
    },
  );

  it('should drop a squash-merged revert with the commit it reverts', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('fix', 'handle empty input');
    commitChange('feat', 'drop Node 18 (#12)', true);
    const reverted = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reverted\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    const message = `Revert "feat!: drop Node 18 (#12)" (#13)\n\nThis reverts commit ${reverted}.`;
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('1.4.3');
    const entries = output.changelogs.flatMap((c) => c.entries);
    expect(entries.map((e) => e.description)).toEqual(['handle empty input']);
  });

  it.each([
    'Reapply "feat!: drop Node 18"',
    'Reapply "feat!: drop Node 18" (#13) (#14)',
    'Revert "Revert "feat!: drop Node 18" (#13)" (#15)',
  ])('should release %s whose revert shipped in an earlier release as the commit it reapplies', (title) => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
    });
    commitChange('feat', 'drop Node 18', true);
    revertHead();
    execSync('git tag v1.4.2', { cwd: tempDir });
    const revert = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reapplied\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    execFileSync('git', ['commit', '-q', '-m', `${title}\n\nThis reverts commit ${revert}.`], { cwd: tempDir });

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('2.0.0');
    expect(output.changelogs.flatMap((c) => c.entries)).toMatchObject([
      { type: 'added', description: 'drop Node 18', breaking: true },
    ]);
  });

  it('should release a change reapplied a second time, after its third toggle shipped', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
    });
    commitChange('feat', 'drop Node 18', true);
    for (let i = 0; i < 3; i++) {
      revertHead();
    }
    execSync('git tag v1.4.2', { cwd: tempDir });
    // Git 2.43+ titles it `Reapply "Reapply "feat!: drop Node 18""`.
    revertHead();

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('2.0.0');
    expect(output.changelogs.flatMap((c) => c.entries)).toMatchObject([
      { type: 'added', description: 'drop Node 18', breaking: true },
    ]);
  });

  it('should drop a squash of several reverts with every commit it reverts, even one it names twice', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('feat', 'add a flag');
    const a = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    commitChange('feat', 'add an option');
    const b = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reverted\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    const message = `Revert "feat: add an option" (#20)\n\nThis reverts commit ${b}.\n\nThis reverts commit ${a}.\n\nThis reverts commit ${b}.`;
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });

    const output = runVersionJson(tempDir);
    expect(output.updates).toEqual([]);
    expect(output.changelogs.flatMap((c) => c.entries)).toEqual([]);
  });

  it('should drop every commit a conventional revert squash names', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('feat', 'add a flag');
    const a = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    commitChange('fix', 'handle empty input');
    const b = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reverted\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    const message = `revert: undo the options work (#20)\n\nThis reverts commit ${a}.\n\nThis reverts commit ${b}.`;
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });

    const output = runVersionJson(tempDir);
    expect(output.updates).toEqual([]);
    expect(output.changelogs.flatMap((c) => c.entries)).toEqual([]);
  });

  it('should drop every change again when the revert of a squash of several reverts is itself reverted', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('feat', 'drop Node 18', true);
    const a = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    commitChange('fix', 'handle empty input');
    const b = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reverted\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    const message = `Revert "fix: handle empty input" (#20)\n\nThis reverts commit ${b}.\n\nThis reverts commit ${a}.`;
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });
    revertHead();
    revertHead();

    const output = runVersionJson(tempDir);
    expect(output.updates).toEqual([]);
    expect(output.changelogs.flatMap((c) => c.entries)).toEqual([]);
  });

  it('should resolve a long chain of reverts that each name the two before them', { timeout: 30_000 }, () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    const hashes: string[] = [];
    for (const message of ['add a flag', 'add an option']) {
      commitChange('feat', message);
      hashes.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim());
    }
    for (let i = 0; i < 60; i++) {
      const message = `Revert "feat: add an option"\n\nThis reverts commit ${hashes.at(-1)}.\n\nThis reverts commit ${hashes.at(-2)}.`;
      writeFileSync(join(tempDir, 'packages/core/index.js'), `// revert ${i}\n`);
      execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
      execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });
      hashes.push(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim());
    }

    // The newest revert in effect is every third one, and the oldest of them, the third revert, restores both changes.
    const output = runVersionJson(tempDir);
    expect(output.changelogs.flatMap((c) => c.entries).map((e) => e.description)).toEqual([
      'add an option',
      'add a flag',
    ]);
  });

  it('should restore every change when a squash of several reverts is reverted', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
      tags: ['v1.4.2'],
    });
    commitChange('feat', 'drop Node 18', true);
    const a = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    commitChange('fix', 'handle empty input');
    const b = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(join(tempDir, 'packages/core/index.js'), '// reverted\n');
    execFileSync('git', ['add', 'packages/core'], { cwd: tempDir });
    const message = `Revert "fix: handle empty input" (#20)\n\nThis reverts commit ${b}.\n\nThis reverts commit ${a}.`;
    execFileSync('git', ['commit', '-q', '-m', message], { cwd: tempDir });
    revertHead();

    const output = runVersionJson(tempDir);
    expect(output.changelogs.flatMap((c) => c.entries)).toMatchObject([
      { type: 'fixed', description: 'handle empty input' },
      { type: 'added', description: 'drop Node 18', breaking: true },
    ]);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('2.0.0');
  });

  it('should release a lone revert of a commit from an earlier release', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
    });
    commitChange('feat', 'add a flag');
    execSync('git tag v1.4.2', { cwd: tempDir });
    revertHead();

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('1.4.3');
    expect(output.changelogs.flatMap((c) => c.entries)).toMatchObject([
      { type: 'removed', originalType: 'revert', description: 'Revert "feat: add a flag"' },
    ]);
  });

  it('should keep a revert of a commit from an earlier release', () => {
    tempDir = createWorkspaceRepo('rk-reverts-', {
      packages: { core: '@test/core' },
      version: '1.4.2',
      config: { preset: 'conventionalcommits', sync: true, versionPrefix: 'v' },
    });
    commitChange('feat', 'add a flag');
    execSync('git tag v1.4.2', { cwd: tempDir });
    revertHead();
    commitChange('fix', 'handle empty input');

    const output = runVersionJson(tempDir);
    expect(output.updates.find((u) => u.packageName === '@test/core')?.newVersion).toBe('1.4.3');
    const entries = output.changelogs.flatMap((c) => c.entries);
    expect(entries.map((e) => e.description)).toEqual(['handle empty input', 'Revert "feat: add a flag"']);
  });
});
