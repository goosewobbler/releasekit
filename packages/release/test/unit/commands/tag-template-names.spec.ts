import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeForge } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReleaseCommand } from '../../../src/commands/release-command.js';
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

const SHAPES = [
  { variable: 'fullPackageName', tagTemplate: '${fullPackageName}@${version}', previous: '@scope/pkg@1.2.3' },
  { variable: 'unscopedPackageName', tagTemplate: '${unscopedPackageName}-v${version}', previous: 'pkg-v1.2.3' },
];
const next = (previous: string) => previous.replace('1.2.3', '1.2.4');

// The real version engine's first import can exceed the 5s default under a full turbo run.
describe.each(SHAPES)('a tagTemplate using $variable', { timeout: 30_000 }, ({ tagTemplate, previous }) => {
  let root: string;
  let repo: string;
  let remote: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GITHUB_EVENT_NAME', '');
    vi.stubEnv('GITHUB_EVENT_PATH', '');
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rk-tag-template-names-')));
    repo = join(root, 'repo');
    remote = join(root, 'remote.git');
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** A scoped monorepo whose packages were last released under another tool's tags, adopted, then given a fix. */
  function setUpRepo(config: Record<string, unknown> = {}): void {
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'monorepo', version: '0.0.0', private: true }));
    writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(
      join(repo, 'releasekit.config.json'),
      JSON.stringify({
        version: { sync: false, packageSpecificTags: true, tagTemplate },
        publish: { npm: { enabled: false } },
        ...config,
      }),
    );
    for (const name of ['pkg', 'other']) {
      mkdirSync(join(repo, 'packages', name), { recursive: true });
      writeFileSync(
        join(repo, 'packages', name, 'package.json'),
        JSON.stringify({ name: `@scope/${name}`, version: '1.2.3' }),
      );
    }
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'add', '-A');
    // Tags sort by creation date, so the setup tags predate the ones the releases create.
    const date = '2020-01-01T00:00:00Z';
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    git(repo, 'tag', previous);
    git(repo, 'tag', previous.replace('pkg', 'other'));
    const at = git(repo, 'rev-parse', 'HEAD');
    const entry = (name: string) => ({ name: `@scope/${name}`, version: '1.2.3', at });
    writeFileSync(
      join(repo, 'releasekit.versions.json'),
      JSON.stringify({ 'packages/other': entry('other'), 'packages/pkg': entry('pkg') }),
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'chore: adopt the version record');
    writeFileSync(join(repo, 'packages', 'pkg', 'index.js'), '// fixed\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'fix: correct a typo');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main', '--tags');
  }

  it("should continue the package's tag series in a release", async () => {
    vi.stubEnv('GITHUB_REPOSITORY', '');
    setUpRepo();

    await createReleaseCommand().parseAsync([
      'node',
      'release',
      '--skip-notes',
      '--skip-github-release',
      '--skip-verification',
      '--project-dir',
      repo,
    ]);

    expect(git(remote, 'tag', '--list', next(previous))).toBe(next(previous));
    expect(git(remote, 'tag', '--points-at', 'main')).toBe(next(previous));
  });

  it('should wait for the merged standing PR until its tags are on the remote', async () => {
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    vi.stubEnv('GITHUB_TOKEN', 'token');
    setUpRepo({ ci: { releaseStrategy: 'standing-pr' } });
    const output = join(root, 'result.json');
    const update = async () => {
      git(repo, 'checkout', '-q', 'main');
      await createStandingPRCommand().parseAsync([
        'node',
        'standing-pr',
        'update',
        '--project-dir',
        repo,
        '--output',
        output,
      ]);
      return JSON.parse(readFileSync(output, 'utf-8')).data;
    };

    const opened = createFakeForge();
    vi.mocked(forgeFor).mockReturnValue(opened);
    await update();
    const manifest = opened.comments.find((comment) => comment.body.startsWith(MANIFEST_MARKER));
    expect(parseManifest(manifest?.body ?? '').versionOutput.tags).toEqual([next(previous)]);

    vi.mocked(forgeFor).mockReturnValue(
      createFakeForge({
        recentlyClosedPRs: [{ number: 7, mergedAt: new Date().toISOString() }],
        comments: [{ id: 1, prNumber: 7, body: manifest?.body ?? '' }],
      }),
    );
    expect(await update()).toEqual({
      action: 'noop',
      reason: expect.stringContaining(`${next(previous)} not on the remote`),
    });

    git(repo, 'tag', next(previous));
    git(repo, 'push', '-q', 'origin', next(previous));
    git(repo, 'checkout', '-q', 'main');
    writeFileSync(join(repo, 'packages', 'pkg', 'index.js'), '// fixed again\n');
    git(repo, 'commit', '-q', '-am', 'fix: correct another typo');
    git(repo, 'push', '-q', 'origin', 'main');
    expect((await update()).action).toBe('created');
  });
});
