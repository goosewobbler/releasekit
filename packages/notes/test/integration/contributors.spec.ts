import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { warn } from '@releasekit/core';
import { createFakeForge, type FakeForge } from '@releasekit/forge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotesCommand } from '../../src/command.js';
import { runPipeline } from '../../src/core/pipeline.js';
import type { ContributorsConfig, ReleaseNotesConfig } from '../../src/core/types.js';
import { parseVersionOutput } from '../../src/input/version-output.js';
import { createProvider } from '../../src/llm/index.js';
import type { LLMProvider } from '../../src/llm/provider.js';

const state = vi.hoisted(() => ({ forge: undefined as unknown as FakeForge }));

vi.mock('@releasekit/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/core')>()),
  warn: vi.fn(),
}));

vi.mock('@releasekit/forge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@releasekit/forge')>()),
  createGitHubForge: () => state.forge,
}));

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/llm/index.js')>()),
  createProvider: vi.fn(),
}));

interface PrSeed {
  number: number;
  username: string;
  association?: string;
  type?: string;
}

function entry(description: string, prNumber?: number) {
  return {
    type: 'fixed',
    description,
    ...(prNumber ? { prNumber: `#${prNumber}`, issueIds: [`#${prNumber}`] } : {}),
  };
}

function versionOutput(entries: ReturnType<typeof entry>[]) {
  return {
    changelogs: [
      {
        packageName: 'my-lib',
        version: '2.0.0',
        previousVersion: '1.0.0',
        revisionRange: 'v1.0.0..HEAD',
        repoUrl: 'https://github.com/acme/my-lib',
        entries,
      },
    ],
  };
}

function bundledVersionOutput() {
  const input = versionOutput([entry('Own fix', 1)]);
  const primary = input.changelogs[0];
  if (!primary) {
    throw new Error('expected the primary changelog');
  }
  return {
    ...input,
    changelogs: [{ ...primary, bundled: [{ packageName: 'lib', versions: ['1.0.1'] }] }],
    bundledReleases: [{ packageName: 'lib', version: '1.0.1', entries: [entry('Bundled fix', 2)] }],
  };
}

function provider(content: string): LLMProvider {
  return {
    name: 'stub',
    capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
    complete: async () => {
      try {
        return { content, structured: JSON.parse(content) };
      } catch {
        return { content };
      }
    },
  };
}

describe('notes CLI contributors', () => {
  let dir: string;
  let outputDir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'releasekit-contributors-'));
    outputDir = path.join(dir, 'notes');
    state.forge = createFakeForge();
    vi.stubEnv('GITHUB_TOKEN', 'token');
    vi.stubEnv('GH_TOKEN', '');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function seedPrs(prs: PrSeed[]): FakeForge {
    state.forge = createFakeForge({
      issues: Object.fromEntries(
        prs.map(({ number, username, association = 'CONTRIBUTOR', type = 'User' }) => [
          number,
          {
            title: `PR ${number}`,
            body: `Body ${number}`,
            labels: [],
            isPullRequest: true,
            author: { login: username, type },
            authorAssociation: association,
          },
        ]),
      ),
    });
    return state.forge;
  }

  async function generate(
    entries: ReturnType<typeof entry>[],
    contributors: ContributorsConfig = {},
    releaseNotes: Partial<ReleaseNotesConfig> = {},
    input: Record<string, unknown> = versionOutput(entries),
  ): Promise<string> {
    const inputPath = path.join(dir, 'version.json');
    fs.writeFileSync(inputPath, JSON.stringify(input));
    fs.writeFileSync(
      path.join(dir, 'releasekit.config.json'),
      JSON.stringify({
        notes: {
          changelog: false,
          releaseNotes: { file: { dir: outputDir }, contributors, ...releaseNotes },
        },
      }),
    );

    await createNotesCommand().parseAsync(['node', 'test', 'generate', '--input', inputPath]);
    return fs.readFileSync(path.join(outputDir, '2.0.0.md'), 'utf8');
  }

  it('should thank external authors before refs and list each credited author once', async () => {
    const forge = seedPrs([
      { number: 1, username: 'alice' },
      { number: 2, username: 'alice' },
      { number: 3, username: 'bob' },
      { number: 4, username: 'dependabot[bot]', type: 'Bot' },
      { number: 5, username: 'excluded-user' },
    ]);
    const getIssue = vi.spyOn(forge, 'getIssue');

    const notes = await generate(
      [
        entry('First fix', 1),
        entry('Second fix', 2),
        entry('Third fix', 3),
        entry('Bot fix', 4),
        entry('Excluded fix', 5),
        entry('Commit without a PR'),
      ],
      { exclude: ['excluded-*'] },
    );

    expect(notes).toContain('- First fix, thank you @alice (PR [#1](https://github.com/acme/my-lib/pull/1))');
    expect(notes).toContain('### Contributors\n\n- @alice\n- @bob');
    expect(notes.match(/- @alice/g)).toHaveLength(1);
    expect(notes).not.toContain('Bot fix, thank you');
    expect(notes).not.toContain('Excluded fix, thank you');
    expect(notes).not.toContain('Commit without a PR, thank you');
    expect(notes).not.toContain('@dependabot');
    expect(notes).not.toContain('@excluded-user');
    expect(getIssue).toHaveBeenCalledTimes(5);
  });

  it('should read an exclude pattern as a literal username glob, not a negation', async () => {
    seedPrs([{ number: 1, username: 'bob' }]);

    const notes = await generate([entry('A fix', 1)], { exclude: ['!alice'] });

    expect(notes).toContain('A fix, thank you @bob');
  });

  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('should list but not thank a %s author', async (association) => {
    seedPrs([{ number: 1, username: 'maintainer', association }]);

    const notes = await generate([entry('Maintainer fix', 1)]);

    expect(notes).toContain('- Maintainer fix (PR [#1]');
    expect(notes).not.toContain('Maintainer fix, thank you');
    expect(notes).toContain('### Contributors\n\n- @maintainer');
  });

  it('should let thanks and list be disabled independently', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);

    const withoutThanks = await generate([entry('A fix', 1)], { thanks: false });
    expect(withoutThanks).not.toContain('thank you @alice');
    expect(withoutThanks).toContain('### Contributors\n\n- @alice');

    const withoutList = await generate([entry('A fix', 1)], { list: false });
    expect(withoutList).toContain('A fix, thank you @alice (PR [#1]');
    expect(withoutList).not.toContain('### Contributors');
  });

  it('should use custom thanks text and list title', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);

    const notes = await generate([entry('A fix', 1)], {
      thanks: { text: ' — thanks ${author}!' },
      list: { title: 'With thanks to' },
    });

    expect(notes).toContain('A fix — thanks @alice! (PR [#1]');
    expect(notes).toContain('### With thanks to\n\n- @alice');
  });

  it('should warn and render no credits without a token', async () => {
    const forge = seedPrs([{ number: 1, username: 'alice' }]);
    const getIssue = vi.spyOn(forge, 'getIssue');
    vi.stubEnv('GITHUB_TOKEN', '');

    const notes = await generate([entry('A fix', 1)]);

    expect(notes).not.toContain('thank you');
    expect(notes).not.toContain('@alice');
    expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('skipping contributor fetch'));
    expect(getIssue).not.toHaveBeenCalled();
  });

  it('should warn and render no credits without a GitHub repository URL', async () => {
    const forge = seedPrs([{ number: 1, username: 'alice' }]);
    const getIssue = vi.spyOn(forge, 'getIssue');
    const input = versionOutput([entry('A fix', 1)]);
    const changelog = input.changelogs[0];
    if (!changelog) {
      throw new Error('expected the changelog');
    }

    const notes = await generate([], {}, {}, { ...input, changelogs: [{ ...changelog, repoUrl: null }] });

    expect(notes).not.toContain('@alice');
    expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('GitHub repository URL'));
    expect(getIssue).not.toHaveBeenCalled();
  });

  it('should warn when a PR lookup fails, rather than credit nobody silently', async () => {
    const forge = seedPrs([
      { number: 1, username: 'alice' },
      { number: 2, username: 'bob' },
    ]);
    const getIssue = forge.getIssue.bind(forge);
    vi.spyOn(forge, 'getIssue').mockImplementation(async (number) => {
      if (number === 2) {
        throw new Error('502 Bad Gateway');
      }
      return getIssue(number);
    });

    const notes = await generate([entry('First fix', 1), entry('Second fix', 2)]);

    expect(notes).toContain('First fix, thank you @alice');
    expect(notes).not.toContain('@bob');
    expect(vi.mocked(warn)).toHaveBeenCalledWith(expect.stringContaining('Could not look up 1 PR(s)'));
  });

  it('should share each PR lookup with LLM context', async () => {
    const forge = seedPrs([{ number: 1, username: 'alice' }]);
    const getIssue = vi.spyOn(forge, 'getIssue');
    vi.mocked(createProvider).mockReturnValue(provider('Polished fix'));

    const notes = await generate(
      [entry('A fix', 1)],
      {},
      {
        llm: { provider: 'openai', model: 'stub', examples: 0, tasks: { enhance: true } },
      },
    );

    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(notes).toContain('Polished fix, thank you @alice (PR [#1]');
  });

  it('should thank categorized entries and put contributors before links', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);
    vi.mocked(createProvider).mockReturnValue(
      provider(JSON.stringify({ entries: [{ index: 0, category: 'New', scope: null }] })),
    );

    const notes = await generate(
      [entry('A fix', 1)],
      {},
      {
        llm: { provider: 'openai', model: 'stub', examples: 0, tasks: { categorize: true } },
        links: { items: [{ label: 'Guide', url: 'https://example.com/guide' }] },
      },
    );

    expect(notes).toContain('### New\n\n- A fix, thank you @alice (PR [#1]');
    expect(notes.indexOf('### Contributors')).toBeLessThan(notes.indexOf('### Links'));
  });

  it('should append the contributor list to LLM prose', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);
    vi.mocked(createProvider).mockReturnValue(provider('Generated release prose.'));

    const notes = await generate(
      [entry('A fix', 1)],
      {},
      {
        llm: { provider: 'openai', model: 'stub', examples: 0, tasks: { releaseNotes: true } },
      },
    );

    expect(notes).toBe('Generated release prose.\n\n### Contributors\n\n- @alice\n');
    expect(notes).not.toContain('thank you');
  });

  it('should credit project-wide entries', async () => {
    seedPrs([{ number: 8, username: 'shared-author' }]);
    const input = {
      ...versionOutput([entry('Own fix')]),
      sharedEntries: [{ ...entry('Shared fix', 8), sharedPackage: true }],
    };

    const notes = await generate([], {}, {}, input);

    expect(notes).toContain('Shared fix, thank you @shared-author (PR [#8]');
    expect(notes).toContain('### Contributors\n\n- @shared-author');
  });

  it('should credit the union of a combined release and its bundled entries', async () => {
    seedPrs([
      { number: 1, username: 'alice' },
      { number: 2, username: 'bundler' },
    ]);
    const notes = await generate([], {}, {}, bundledVersionOutput());

    expect(notes).toContain('Bundled fix, thank you @bundler (PR [#2]');
    expect(notes).toContain('### Contributors\n\n- @alice\n- @bundler');
    expect(notes.indexOf('### lib 1.0.1')).toBeLessThan(notes.indexOf('### Contributors'));
  });

  it('should put contributors after bundled entries and before categorized links', async () => {
    seedPrs([
      { number: 1, username: 'alice' },
      { number: 2, username: 'bundler' },
    ]);
    vi.mocked(createProvider).mockReturnValue(
      provider(JSON.stringify({ entries: [{ index: 0, category: 'New', scope: null }] })),
    );

    const notes = await generate(
      [],
      {},
      {
        llm: { provider: 'openai', model: 'stub', examples: 0, tasks: { categorize: true } },
        links: { items: [{ label: 'Guide', url: 'https://example.com/guide' }] },
      },
      bundledVersionOutput(),
    );

    expect(notes.indexOf('### lib 1.0.1')).toBeLessThan(notes.indexOf('### Contributors'));
    expect(notes.indexOf('### Contributors')).toBeLessThan(notes.indexOf('### Links'));
  });

  it('should put contributors after bundled entries in LLM prose', async () => {
    seedPrs([
      { number: 1, username: 'alice' },
      { number: 2, username: 'bundler' },
    ]);
    vi.mocked(createProvider).mockReturnValue(provider('Generated release prose.'));

    const notes = await generate(
      [],
      {},
      {
        llm: { provider: 'openai', model: 'stub', examples: 0, tasks: { releaseNotes: true } },
      },
      bundledVersionOutput(),
    );

    expect(notes.indexOf('Generated release prose.')).toBeLessThan(notes.indexOf('### lib 1.0.1'));
    expect(notes.indexOf('### lib 1.0.1')).toBeLessThan(notes.indexOf('### Contributors'));
    expect(notes).toContain('- Bundled fix (PR [#2]');
    expect(notes).not.toContain('thank you');
    expect(notes).toContain('### Contributors\n\n- @alice\n- @bundler');
  });

  it('should expose authors and contributors to custom templates', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);
    const templatePath = path.join(dir, 'release.ejs');
    fs.writeFileSync(
      templatePath,
      '<% for (const v of versions) { %><% for (const e of v.entries) { %><%- e.line %>|<%= e.author %>\n<% } %><%= v.contributors.join(",") %><% } %>',
    );

    const notes = await generate([entry('A fix', 1)], {}, { templates: { path: templatePath } });

    expect(notes).toContain('A fix, thank you @alice (PR [#1]');
    expect(notes).toContain('|@alice\n@alice');
  });

  it('should leave CHANGELOG.md free of contributor credits', async () => {
    seedPrs([{ number: 1, username: 'alice' }]);
    const inputPath = path.join(dir, 'version.json');
    const changelogPath = path.join(dir, 'CHANGELOG.md');
    fs.writeFileSync(inputPath, JSON.stringify(versionOutput([entry('A fix', 1)])));
    fs.writeFileSync(
      path.join(dir, 'releasekit.config.json'),
      JSON.stringify({
        notes: {
          changelog: { file: changelogPath },
          releaseNotes: { file: { dir: outputDir }, contributors: {} },
        },
      }),
    );

    await createNotesCommand().parseAsync(['node', 'test', 'generate', '--input', inputPath]);

    const changelog = fs.readFileSync(changelogPath, 'utf8');
    const notes = fs.readFileSync(path.join(outputDir, '2.0.0.md'), 'utf8');
    expect(changelog).toContain('A fix (PR [#1]');
    expect(changelog).not.toContain('thank you');
    expect(changelog).not.toContain('### Contributors');
    expect(notes).toContain('A fix, thank you @alice');
  });

  it('should not fetch contributors when release notes are skipped', async () => {
    const forge = seedPrs([{ number: 1, username: 'alice' }]);
    const getIssue = vi.spyOn(forge, 'getIssue');
    const input = versionOutput([entry('A fix', 1)]);

    await runPipeline(
      parseVersionOutput(JSON.stringify(input)),
      { changelog: false, releaseNotes: { contributors: {} } },
      false,
      { skipReleaseNotes: true },
    );

    expect(getIssue).not.toHaveBeenCalled();
  });
});
