import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeForge } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStandingPRCommand } from '../../../src/commands/standing-pr-command.js';
import { forgeFor } from '../../../src/github.js';
import { MANIFEST_MARKER, parseManifest } from '../../../src/standing-pr/standing-pr.js';

vi.mock('../../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/github.js')>()),
  forgeFor: vi.fn(),
}));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

// Runs the real version engine, whose first import can exceed the 5s default under a full turbo run.
describe('recovering from a refused standing-PR publish', { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let remote: string;

  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GITHUB_EVENT_NAME', '');
    vi.stubEnv('GITHUB_EVENT_PATH', '');
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rk-refused-publish-')));
    repo = join(root, 'repo');
    remote = join(root, 'remote.git');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function setUpRepo(): void {
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'monorepo', version: '0.0.0', private: true }));
    writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(
      join(repo, 'releasekit.config.json'),
      JSON.stringify({
        version: { sync: false, packageSpecificTags: true },
        publish: { npm: { enabled: false } },
        ci: { releaseStrategy: 'standing-pr' },
      }),
    );
    for (const name of ['a', 'b']) {
      mkdirSync(join(repo, 'packages', name), { recursive: true });
      writeFileSync(join(repo, 'packages', name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    }
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'add', '-A');
    // Tags sort by creation date, so the setup tags predate any tag a release creates.
    const date = '2020-01-01T00:00:00Z';
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    git(repo, 'tag', 'a@v1.0.0');
    git(repo, 'tag', 'b@v1.0.0');
    const at = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(
      join(repo, 'releasekit.versions.json'),
      JSON.stringify({
        'packages/a': { name: 'a', version: '1.0.0', at },
        'packages/b': { name: 'b', version: '1.0.0', at },
      }),
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'chore: add the version record');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main', '--tags');
  }

  const standingPR = (...args: string[]) =>
    createStandingPRCommand().parseAsync(['node', 'standing-pr', ...args, '--project-dir', repo]);

  it("should offer the refused release's versions again once the record and changelogs are restored", async () => {
    const forge = createFakeForge({ actorPermissions: { maintainer: 'maintain' } });
    vi.mocked(forgeFor).mockReturnValue(forge);
    setUpRepo();
    writeFileSync(join(repo, 'packages', 'a', 'index.js'), '// a feature\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: add a feature');
    git(repo, 'push', '-q', 'origin', 'main');

    await standingPR('update');

    const offered = (prNumber: number) => {
      const body = forge.upsertedComments
        .filter((c) => c.prNumber === prNumber && c.marker === MANIFEST_MARKER)
        .at(-1)?.body;
      return body && parseManifest(body).versionOutput.updates.map((u) => [u.packageName, u.newVersion]);
    };
    const [pr] = forge.createdPullRequests;
    const prNumber = 42;
    const refusedVersions = offered(prNumber);
    expect(refusedVersions).toEqual([['a', '1.1.0']]);

    const headSha = git(repo, 'rev-parse', 'release/next');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--squash', 'release/next');
    git(repo, 'commit', '-q', '-m', `${pr?.title} (#${prNumber})`);
    git(repo, 'push', '-q', 'origin', 'main');
    const releaseCommit = git(repo, 'rev-parse', 'HEAD');
    vi.spyOn(forge, 'getPullRequest').mockResolvedValue({
      body: pr?.body ?? '',
      labels: [],
      headRef: 'release/next',
      headSha,
      merged: true,
      mergeCommitSha: releaseCommit,
      mergedBy: { login: 'maintainer', type: 'User' },
    });
    vi.spyOn(forge, 'listRecentlyClosedPullRequests').mockResolvedValue([
      { number: prNumber, mergedAt: new Date().toISOString() },
    ]);
    // The publish refuses a manifest that someone other than the bot edited last.
    const manifest = forge.comments.find((c) => c.body.startsWith(MANIFEST_MARKER));
    manifest?.editors.unshift({ login: 'writer', type: 'User' });

    await expect(standingPR('publish', '--pr', String(prNumber))).rejects.toThrow('process.exit');

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`The release manifest on #${prNumber} was last edited by 'writer'`),
    );
    expect(git(remote, 'tag', '--list', 'a@*')).toBe('a@v1.0.0');

    git(
      repo,
      'restore',
      `--source=${releaseCommit}^`,
      '--staged',
      '--worktree',
      '--',
      'releasekit.versions.json',
      ':(glob)**/CHANGELOG.md',
    );
    git(repo, 'commit', '-q', '-m', 'chore: restore the version record after the refused release');
    git(repo, 'push', '-q', 'origin', 'main');

    await standingPR('update');

    expect(offered(prNumber + 1)).toEqual(refusedVersions);
    expect(git(remote, 'tag', '--list', 'a@*')).toBe('a@v1.0.0');
    expect(git(repo, 'tag', '--list', 'a@*')).toBe('a@v1.0.0');
  });
});
