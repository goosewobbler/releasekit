import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeForge } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReleaseCommand } from '../../src/commands/release-command.js';
import { forgeFor } from '../../src/github.js';

vi.mock('../../src/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/github.js')>()),
  forgeFor: vi.fn(),
}));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

const REPO_URL = 'https://github.com/owner/repo';

// Runs the real version, notes and publish steps, whose first imports can exceed the 5s default under a full turbo run.
describe('bundled release notes in a release', { timeout: 30_000 }, () => {
  let root: string;
  let repo: string;
  let bin: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rk-bundled-notes-')));
    repo = join(root, 'repo');
    bin = join(root, 'bin');
    mkdirSync(bin);
    // A fake `gh` that saves each GitHub release's body as <bin>/<tag>.md.
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        '[ "$2" = view ] && exit 1',
        'tag="$3"',
        'while [ $# -gt 0 ]; do',
        `  [ "$1" = --notes-file ] && cp "$2" "${bin}/$tag.md"`,
        '  shift',
        'done',
        `echo "${REPO_URL}/releases/tag/$tag"`,
      ].join('\n'),
    );
    chmodSync(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GITHUB_EVENT_NAME', '');
    vi.stubEnv('GITHUB_EVENT_PATH', '');
    vi.stubEnv('GITHUB_SHA', undefined);
    vi.stubEnv('GITHUB_REPOSITORY', 'owner/repo');
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.stubEnv('GH_TOKEN', '');
    vi.mocked(forgeFor).mockReturnValue(createFakeForge());
    // The notes step bundles its own GitHub client, so its PR lookups are answered at the HTTP layer.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url !== 'https://api.github.com/repos/owner/repo/issues/12') {
          return new Response('{"message":"Not Found"}', { status: 404 });
        }
        return Response.json({
          number: 12,
          title: 'Plug a leak',
          body: '',
          state: 'closed',
          labels: [],
          pull_request: {},
          user: { login: 'outsider', type: 'User' },
          author_association: 'CONTRIBUTOR',
        });
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  function setUpRepo(skipPackages: string[]): void {
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'monorepo', version: '0.0.0', private: true }));
    writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(
      join(repo, 'releasekit.config.json'),
      JSON.stringify({
        version: {
          sync: false,
          packageSpecificTags: true,
          groups: { app: { packages: ['app', 'lib'], sync: 'linked' } },
          primaryPackages: ['app'],
        },
        notes: { changelog: { mode: 'both' }, releaseNotes: { contributors: {} } },
        publish: { npm: { enabled: false }, githubRelease: { skipPackages } },
      }),
    );
    const manifests = {
      app: { name: 'app', version: '1.0.0', repository: REPO_URL, dependencies: { lib: '^1.0.0' } },
      lib: { name: 'lib', version: '1.0.0', repository: REPO_URL },
    };
    for (const [name, manifest] of Object.entries(manifests)) {
      mkdirSync(join(repo, 'packages', name), { recursive: true });
      writeFileSync(join(repo, 'packages', name, 'package.json'), JSON.stringify(manifest));
    }
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'add', '-A');
    // Tags sort by creation date, so the setup tags predate the ones the release creates.
    const date = '2020-01-01T00:00:00Z';
    execFileSync('git', ['commit', '-q', '-m', 'chore: init'], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    git(repo, 'tag', 'app@v1.0.0');
    git(repo, 'tag', 'lib@v1.0.0');
    const at = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(
      join(repo, 'releasekit.versions.json'),
      JSON.stringify({
        'packages/app': { name: 'app', version: '1.0.0', at },
        'packages/lib': { name: 'lib', version: '1.0.0', at },
      }),
    );
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'chore: add the version record');
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-q', 'origin', 'main', '--tags');
  }

  function commit(pkg: string, message: string): void {
    writeFileSync(join(repo, 'packages', pkg, 'index.js'), `// ${message}\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', message);
  }

  it("should bundle a dependency's release into its primary's notes and credit its outside author, but not in the changelog", async () => {
    setUpRepo(['lib']);
    commit('lib', 'fix(app,lib): plug a leak (#12)');
    commit('app', 'feat(app): add a feature');
    const output = join(root, 'release.json');

    await createReleaseCommand().parseAsync([
      'node',
      'release',
      '--skip-verification',
      '--json',
      '--output',
      output,
      '--project-dir',
      repo,
    ]);

    const bundled = '### lib 1.1.0\n\n#### Fixed\n\n- plug a leak, thank you @outsider (PR [#12]';
    const contributors = '### Contributors\n\n- @outsider';
    const body = readFileSync(join(bin, 'app@v1.1.0.md'), 'utf-8');
    expect(body).toContain(bundled);
    expect(body).toContain(contributors);
    const { data } = JSON.parse(readFileSync(output, 'utf-8'));
    expect(data.releaseNotes.app).toContain(bundled);
    expect(data.releaseNotes.app).toContain(contributors);

    const changelog = git(repo, 'show', 'HEAD:CHANGELOG.md');
    expect(changelog).toContain('- **app,lib**: plug a leak');
    expect(changelog).not.toContain('thank you');
    expect(changelog).not.toContain('@outsider');
    expect(git(repo, 'show', 'HEAD:packages/lib/CHANGELOG.md')).toContain('- plug a leak');
  });

  it("should link a dependency's own releases, from this run and an earlier one", async () => {
    setUpRepo([]);
    const release = (...args: string[]) =>
      createReleaseCommand().parseAsync(['node', 'release', '--skip-verification', '--project-dir', repo, ...args]);
    commit('lib', 'fix(lib): plug a leak');
    await release('--target', 'lib');
    commit('lib', 'fix(lib): plug another leak (#12)');
    commit('app', 'feat(app): add a feature');
    await release();

    const tags = git(repo, 'tag', '--list', 'lib@*').split('\n').slice(1);
    expect(tags).toHaveLength(2);
    const links = tags.map(
      (tag) => `[${tag.replace('lib@v', '')}](${REPO_URL}/releases/tag/${encodeURIComponent(tag)})`,
    );
    const app = git(repo, 'tag', '--list', 'app@*').split('\n').at(-1);
    const body = readFileSync(join(bin, `${app}.md`), 'utf-8');
    expect(body).toContain(`\n\nRelease notes: ${links.join(', ')}`);
    expect(body).not.toContain('plug a leak');
    expect(body).toContain('### Contributors\n\n- @outsider');
    expect(readFileSync(join(bin, `${tags[0]}.md`), 'utf-8')).toContain('plug a leak');
  });

  it('should bundle a dependency in full when the run creates no GitHub releases', async () => {
    setUpRepo([]);
    commit('lib', 'fix(lib): plug a leak');
    commit('app', 'feat(app): add a feature');
    const output = join(root, 'release.json');

    await createReleaseCommand().parseAsync([
      'node',
      'release',
      '--skip-github-release',
      '--skip-verification',
      '--json',
      '--output',
      output,
      '--project-dir',
      repo,
    ]);

    const { data } = JSON.parse(readFileSync(output, 'utf-8'));
    expect(data.releaseNotes.app).toContain('### lib 1.1.0\n\n#### Fixed\n\n- plug a leak');
  });
});
