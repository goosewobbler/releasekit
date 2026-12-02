/**
 * Runs the built VersionEngine API against a temp git repo, with skipReleasedAfter set the way release sets it on a
 * re-run. Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runVersionEngine } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo } from '../utils/workspace.js';

let tempDir: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: tempDir, encoding: 'utf8' }).trim();

function commitTo(pkg: string, message: string): string {
  writeFileSync(join(tempDir, 'packages', pkg, 'index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, 'fix', message, undefined, false, [`packages/${pkg}`]);
  return git('rev-parse', 'HEAD');
}

/** Records each package's last release at the commit it was computed at. */
function recordReleases(releases: Record<string, { version: string; at: string }>) {
  const record = Object.fromEntries(
    Object.entries(releases).map(([name, entry]) => [`packages/${name}`, { name, ...entry }]),
  );
  writeFileSync(join(tempDir, 'releasekit.versions.json'), JSON.stringify(record));
  git('add', 'releasekit.versions.json');
  git('commit', '-qm', 'chore: release', '--no-verify');
}

function releasedVersions(skipReleasedAfter: string): Array<[string, string]> {
  return runVersionEngine(tempDir, { skipReleasedAfter }).updates.map((u) => [u.packageName, u.newVersion]);
}

describe('skipReleasedAfter', () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  function createRepo(packages: string[]) {
    tempDir = createWorkspaceRepo('rk-released-', {
      packages: Object.fromEntries(packages.map((pkg) => [pkg, pkg])),
      version: '1.0.0',
      config: { preset: 'conventionalcommits', sync: false, versionPrefix: 'v', packageSpecificTags: true },
    });
    return git('rev-parse', 'HEAD');
  }

  it("should skip a package released at a later commit than the run's and bump one released before it", () => {
    const start = createRepo(['pkg-a', 'pkg-b']);
    commitTo('pkg-a', 'correct a typo in a');
    const runCommit = commitTo('pkg-b', 'correct a typo in b');
    const later = commitTo('pkg-a', 'correct another typo in a');
    recordReleases({ 'pkg-a': { version: '1.0.1', at: later }, 'pkg-b': { version: '1.0.0', at: start } });

    expect(releasedVersions(runCommit)).toEqual([['pkg-b', '1.0.1']]);
  });

  it("should skip a package released at the run's own commit", () => {
    const start = createRepo(['pkg-a', 'pkg-b']);
    const runCommit = commitTo('pkg-a', 'correct a typo in a');
    commitTo('pkg-b', 'correct a typo in b');
    recordReleases({ 'pkg-a': { version: '1.0.1', at: runCommit }, 'pkg-b': { version: '1.0.0', at: start } });
    commitTo('pkg-a', 'correct another typo in a');

    expect(releasedVersions(runCommit)).toEqual([['pkg-b', '1.0.1']]);
  });
});
