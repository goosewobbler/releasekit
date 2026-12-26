import { beforeEach, describe, expect, it, vi } from 'vitest';
import { processInput } from '../../src/index.js';
import type { CompleteResult, LLMMessage } from '../../src/llm/messages.js';

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/llm/index.js')>()),
  createProvider: vi.fn(),
}));

vi.mock('../../src/llm/context/prFetcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/llm/context/prFetcher.js')>();
  const authors: Record<number, string> = {
    11: 'dependabot[bot]',
    12: 'renovate[bot]',
    13: 'release-bot[bot]',
    14: 'renovate-docs',
    21: 'ana',
    22: 'ben',
  };
  return {
    ...actual,
    resolveGitHubToken: () => 'token',
    fetchPullRequestContext: async (
      _owner: string,
      _repo: string,
      numbers: number[],
      _token: string,
      cache: Map<number, unknown>,
    ) => {
      for (const number of numbers) {
        cache.set(number, {
          number,
          title: '',
          body: '',
          author: { login: authors[number], type: number > 20 ? 'User' : 'Bot' },
        });
      }
    },
  };
});

const entry = (description: string, over: Record<string, unknown> = {}) => ({
  type: 'changed',
  originalType: 'chore',
  description,
  ...over,
});
const entries = [
  entry('update Electron', { scope: 'deps', prNumber: '#3', issueIds: ['#3', '#1'] }),
  entry('test the parser', { scope: 'test' }),
  entry('update Biome (#4)', { scope: 'deps-dev', prNumber: '#4' }),
  entry('update Node, dropping 20', { scope: 'deps', breaking: true }),
];

const REFS =
  '(PRs [#3](https://github.com/o/r/pull/3), [#4](https://github.com/o/r/pull/4) · closes [#1](https://github.com/o/r/issues/1))';

let combineResponse: () => string;
let combinePrompts: string[];
let combineSystems: string[];
let leadInFor: string | undefined;

beforeEach(async () => {
  combinePrompts = [];
  combineSystems = [];
  leadInFor = undefined;
  const { createProvider } = await import('../../src/llm/index.js');
  vi.mocked(createProvider).mockReturnValue({
    name: 'stub',
    capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
    async complete([system, user]: LLMMessage[]): Promise<CompleteResult> {
      const content = user?.content ?? '';
      if (system?.content.startsWith('You are combining')) {
        combinePrompts.push(content);
        combineSystems.push(system.content);
        return { content: combineResponse() };
      }
      if (system?.content.startsWith('You are writing release notes')) {
        return { content: 'LLM prose' };
      }
      if (system?.content.startsWith('You are improving')) {
        return { content: `Reworded: ${content.split('\n')[1]}` };
      }
      const categorized = [...content.matchAll(/<entry index="(\d+)"[^>]*>\n(.*)/g)].map(([, index, description]) => ({
        index: Number(index),
        description,
        category: 'Developer',
        scope: description?.startsWith('update') ? 'Dependencies' : 'Testing',
        leadIn: description === leadInFor ? 'Desktop runtime' : null,
      }));
      return { content: JSON.stringify({ entries: categorized }) };
    },
  });
});

async function render(
  combineDependencies: boolean | undefined,
  tasks = { enhance: true, categorize: true },
  inputEntries: unknown[] = entries,
  pullRequests = false,
) {
  const input = {
    changelogs: [
      {
        packageName: 'app',
        version: '1.1.0',
        previousVersion: 'v1.0.0',
        revisionRange: 'v1.0.0..HEAD',
        repoUrl: 'https://github.com/o/r',
        entries: inputEntries,
      },
    ],
  };
  const llm = {
    provider: 'openai' as const,
    model: 'stub',
    examples: 0,
    context: { pullRequests },
    retry: { maxAttempts: 1 },
    tasks,
    combineDependencies,
    categories: [{ name: 'Developer', description: 'Internal changes' }],
  };
  const result = await processInput(JSON.stringify(input), { changelog: false, releaseNotes: { llm } }, false);
  return result.releaseNotes?.app;
}

describe('combineDependencies', () => {
  it.each([
    ['the combined enhance and categorize task', { enhance: true, categorize: true }],
    ['the categorize task alone', { enhance: false, categorize: true }],
  ])('should merge dependency entries into the first after %s, keeping refs and breaking entries', async (_, tasks) => {
    combineResponse = () => 'Updated Electron and Biome';

    const notes = await render(undefined, tasks);

    expect(notes).toContain(
      '### Breaking\n\n- **Dependencies**: update Node, dropping 20\n\n' +
        `### Developer\n\n- **Dependencies**: Updated Electron and Biome ${REFS}\n- **Testing**: test the parser`,
    );
    expect(notes).not.toContain('update Biome');
    expect(combinePrompts).toHaveLength(1);
    expect(combinePrompts[0]).not.toContain('dropping 20');
    expect(combinePrompts[0]).not.toContain('#4');
  });

  it('should ask again when the reply is not one clean sentence', async () => {
    const replies = ['Here it is:\n\nUpdated Electron and Biome', 'Updated Electron and Biome in #4', 'Updated both'];
    combineResponse = () => replies.shift() ?? '';

    expect(await render(true)).toContain(`- **Dependencies**: Updated both ${REFS}`);
    expect(combinePrompts[0]).toContain('update Electron');
  });

  it.each([
    [
      'fails',
      () => {
        throw new Error('API down');
      },
    ],
    ['returns nothing', () => ' '],
  ])('should keep the entries separate when the call %s', async (_, response) => {
    combineResponse = response;

    const notes = await render(true);

    expect(notes).toContain('update Electron');
    expect(notes).toContain('update Biome');
    expect(notes).not.toContain('Updated 2 dependencies');
  });

  it('should leave out an entry the model gave a lead-in', async () => {
    combineResponse = () => 'Updated Biome and Node';
    leadInFor = 'update Electron';

    const notes = await render(undefined, undefined, [
      entry('update Electron', { scope: 'deps' }),
      entry('update Biome', { scope: 'deps' }),
      entry('update Node', { scope: 'deps' }),
    ]);

    expect(notes).toContain('**Desktop runtime**: update Electron');
    expect(notes).toContain('Updated Biome and Node');
    expect(combinePrompts[0]).not.toContain('Electron');
  });

  it.each([
    ['feat', 'added'],
    ['fix', 'fixed'],
    ['revert', 'removed'],
    ['security', 'changed'],
  ])('should leave out a %s commit that has a dependency scope', async (originalType, type) => {
    combineResponse = () => 'Updated Electron and Biome';

    const notes = await render(undefined, undefined, [
      ...entries,
      entry('patch lodash', { type, originalType, scope: 'deps' }),
    ]);

    expect(notes).toContain('patch lodash');
    expect(combinePrompts[0]).not.toContain('lodash');
  });

  it('should leave out a Renovate update marked as a security fix', async () => {
    combineResponse = () => 'Updated Electron and Biome';

    const notes = await render(
      undefined,
      undefined,
      [...entries, entry('update lodash [SECURITY]', { type: 'fixed', originalType: 'fix', prNumber: '#12' })],
      true,
    );

    expect(notes).toContain('update lodash [SECURITY]');
    expect(combinePrompts[0]).not.toContain('lodash');
  });

  it('should drop the label when the merged entries have different scopes', async () => {
    combineResponse = () => 'Updated Biome and the checkout action';

    const notes = await render(undefined, undefined, [
      entry('update Biome', { scope: 'deps' }),
      entry('bump the checkout action', { scope: 'deps' }),
    ]);

    expect(notes).toContain('\n- Updated Biome and the checkout action');
  });

  it('should merge fixes from Dependabot and Renovate', async () => {
    combineResponse = () => 'Updated two things';

    const notes = await render(
      undefined,
      undefined,
      [
        entry('update Electron', { originalType: 'fix', prNumber: '#11' }),
        entry('update Biome', { originalType: 'fix', prNumber: '#12' }),
      ],
      true,
    );

    expect(notes).toContain('Updated two things');
    expect(notes).not.toContain('update Biome');
  });

  it('should tell the model one line outranks the style', async () => {
    combineResponse = () => 'Updated Electron and Biome';

    await render(true);

    expect(combineSystems[0]).toContain('whatever the style below says');
  });

  it('should treat a Dependabot or Renovate PR as a dependency update whatever its scope', async () => {
    combineResponse = () => 'Updated two things';

    const notes = await render(
      undefined,
      undefined,
      [
        entry('update Electron', { prNumber: '#11' }),
        entry('update Biome', { prNumber: '#12' }),
        entry('update Node', { prNumber: '#13' }),
        entry('update Docs', { prNumber: '#14' }),
      ],
      true,
    );

    expect(notes).toContain('- **Dependencies**: Updated two things');
    expect(notes).toContain('update Node');
    expect(notes).toContain('update Docs');
    expect(combinePrompts).toHaveLength(1);
  });

  it('should leave entries alone when the option is false or only one entry is a dependency update', async () => {
    expect(await render(false)).toContain('update Biome');
    expect(await render(undefined, undefined, [entries[0], entries[1]])).toContain('update Electron');
    expect(combinePrompts).toEqual([]);
  });
});

describe('dependency updates in bundled sections', () => {
  const PLACEHOLDER = entry('Update version to 1.1.0', { originalType: undefined });
  const libFix = entry('fix lib', { type: 'fixed', originalType: 'fix' });
  const libUpdate = entry('update Vite', { scope: 'deps', prNumber: '#21', issueIds: ['#21', '#5'] });
  const pluginUpdate = entry('update Rollup', { scope: 'deps', prNumber: '#22' });

  async function renderBundled(
    { own, lib, plugin = [] }: { own: unknown[]; lib: unknown[]; plugin?: unknown[] },
    llm: Record<string, unknown> = {},
    config: Record<string, unknown> = {},
    notesConfig: Record<string, unknown> = {},
  ) {
    const input = {
      changelogs: [
        {
          packageName: 'app',
          version: '1.1.0',
          previousVersion: 'v1.0.0',
          revisionRange: 'v1.0.0..HEAD',
          repoUrl: 'https://github.com/o/r',
          entries: own,
          bundled: [
            { packageName: 'lib', versions: ['2.0.0'] },
            { packageName: 'plugin', versions: ['3.0.0'] },
          ],
        },
      ],
      bundledReleases: [
        { packageName: 'lib', version: '2.0.0', tag: 'lib@v2.0.0', entries: lib },
        { packageName: 'plugin', version: '3.0.0', tag: 'plugin@v3.0.0', entries: plugin },
      ],
    };
    const releaseNotes = {
      contributors: {},
      ...notesConfig,
      llm: {
        provider: 'openai' as const,
        model: 'stub',
        examples: 0,
        context: { pullRequests: false },
        retry: { maxAttempts: 1 },
        tasks: { enhance: true, categorize: true },
        categories: [{ name: 'Developer', description: 'Internal changes' }],
        ...llm,
      },
    };
    const result = await processInput(JSON.stringify(input), { changelog: false, releaseNotes, ...config }, false);
    return result.releaseNotes?.app;
  }

  it("should join the primary's combined entry, keeping refs, thanks and breaking entries", async () => {
    combineResponse = () => 'Updated Electron, Vite and Rollup';

    const notes = await renderBundled({
      own: entries.slice(0, 2),
      lib: [libFix, libUpdate, entry('update Node, dropping 20', { scope: 'deps', breaking: true })],
      plugin: [pluginUpdate],
    });

    const pull = (n: number) => `[#${n}](https://github.com/o/r/pull/${n})`;
    const issue = (n: number) => `[#${n}](https://github.com/o/r/issues/${n})`;
    expect(notes).toContain(
      '### Developer\n\n- **Dependencies**: Updated Electron, Vite and Rollup, thank you @ana, thank you @ben ' +
        `(PRs ${pull(3)}, ${pull(21)}, ${pull(22)} · closes ${issue(1)}, ${issue(5)})\n- **Testing**: test the parser\n\n` +
        '### lib 2.0.0\n\n#### Breaking\n\n- **deps**: Reworded: update Node, dropping 20\n\n' +
        '#### Fixed\n\n- Reworded: fix lib\n',
    );
    expect(notes).not.toContain('### plugin');
    expect(combinePrompts).toHaveLength(1);
  });

  it.each([
    ['has no dependency entry', [entries[1]]],
    ['has only its placeholder', [PLACEHOLDER]],
  ])('should form one entry when the primary %s', async (_, own) => {
    combineResponse = () => 'Updated Vite and Rollup';

    const notes = await renderBundled({ own, lib: [libUpdate], plugin: [pluginUpdate] });

    expect(notes).toContain('- **Dependencies**: Updated Vite and Rollup');
    expect(notes).not.toContain('Update version');
    expect(notes).not.toMatch(/### (lib|plugin)/);
  });

  it('should list the moved entries separately when the merge call fails', async () => {
    combineResponse = () => {
      throw new Error('API down');
    };

    const notes = await renderBundled({ own: [entries[0]], lib: [libUpdate] });

    expect(notes).toMatch(/### Developer\n\n.*update Electron.*\n.*update Vite/);
    expect(notes).not.toContain('### lib');
  });

  it.each([
    ['combineDependencies is false', { combineDependencies: false }],
    ['only enhance is on', { tasks: { enhance: true } }],
  ])('should stay in their section when %s', async (_, llm) => {
    const notes = await renderBundled({ own: [entries[0]], lib: [libUpdate] }, llm);

    expect(notes).toMatch(
      /### lib 2\.0\.0\n\n#### Dependencies & version bumps\n\n- \*\*deps\*\*: Reworded: update Vite/,
    );
  });

  it('should stay in their section when prose replaces the entries', async () => {
    const notes = await renderBundled(
      { own: [entries[0]], lib: [libUpdate] },
      { tasks: { categorize: true, releaseNotes: true } },
    );

    expect(notes).toMatch(/^LLM prose\n\n### lib 2\.0\.0\n\n.*\n\n- \*\*deps\*\*: update Vite/);
  });

  it("should keep a primary's configured links when its only entry is the placeholder", async () => {
    const notes = await renderBundled({ own: [PLACEHOLDER], lib: [libFix] }, undefined, undefined, {
      links: { items: [{ label: 'Migration guide', url: 'https://example.com/migrate' }] },
    });

    expect(notes).toContain('### Links\n\n- [Migration guide](https://example.com/migrate)');
  });

  it('should keep the section of a package linked to its own release', async () => {
    const notes = await renderBundled({ own: [entries[0]], lib: [libUpdate] }, undefined, {
      githubRelease: { perPackage: true, skipPackages: [] },
    });

    expect(notes).toContain('### lib 2.0.0\n\nRelease notes: [2.0.0]');
    expect(notes).not.toContain('update Vite');
  });

  it.each([
    ['enhance', { enhance: true }],
    ['categorize', { categorize: true }],
    ['enhance and categorize', { enhance: true, categorize: true }],
  ])("should not show a primary's placeholder above a bundled fix with %s", async (_, tasks) => {
    const notes = await renderBundled({ own: [PLACEHOLDER], lib: [libFix] }, { tasks });

    expect(notes).toContain('fix lib');
    expect(notes).not.toContain('Update version');
  });
});
