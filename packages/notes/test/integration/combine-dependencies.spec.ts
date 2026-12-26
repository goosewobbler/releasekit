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
        cache.set(number, { number, title: '', body: '', author: { login: authors[number], type: 'Bot' } });
      }
    },
  };
});

const entry = (description: string, over: Record<string, unknown> = {}) => ({ type: 'chore', description, ...over });
const entries = [
  entry('update Electron', { scope: 'deps', prNumber: '#3', issueIds: ['#3', '#1'] }),
  entry('test the parser', { scope: 'test' }),
  entry('update Biome (#4)', { scope: 'deps' }),
  entry('update Node, dropping 20', { scope: 'deps', breaking: true }),
];

const REFS =
  '(PRs [#3](https://github.com/o/r/pull/3), [#4](https://github.com/o/r/pull/4) · closes [#1](https://github.com/o/r/issues/1))';

let combineResponse: () => string;
let combinePrompts: string[];
let combineSystems: string[];
let rewriteDescriptions: boolean;
let leadInFor: string | undefined;

beforeEach(async () => {
  combinePrompts = [];
  combineSystems = [];
  rewriteDescriptions = false;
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
      const categorized = [...content.matchAll(/<entry index="(\d+)"[^>]*>\n(.*)/g)].map(([, index, description]) => ({
        index: Number(index),
        description: rewriteDescriptions ? `Rewrote ${index} (#9021)` : description,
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
  instructions?: Record<string, string>,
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
    prompts: instructions ? { instructions } : undefined,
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

  it('should leave out a feature that has a dependency scope', async () => {
    combineResponse = () => 'Updated Electron and Biome';

    const notes = await render(undefined, undefined, [
      ...entries,
      entry('add dependency graph view', { scope: 'deps', originalType: 'feat' }),
    ]);

    expect(notes).toContain('add dependency graph view');
    expect(combinePrompts[0]).not.toContain('graph');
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

  it('should leave a fix out of the merge', async () => {
    combineResponse = () => 'Updated Electron and Biome';

    const notes = await render(undefined, undefined, [
      ...entries,
      entry('patch lodash CVE', { scope: 'deps', originalType: 'fix' }),
    ]);

    expect(notes).toContain('patch lodash CVE');
    expect(combinePrompts[0]).not.toContain('lodash');
  });

  it('should not read a PR number the model wrote into a description', async () => {
    combineResponse = () => 'Updated Electron and Biome';
    rewriteDescriptions = true;

    const notes = await render(undefined, undefined, [
      entry('Bump electron', { scope: 'deps' }),
      entry('Bump biome', { scope: 'deps' }),
    ]);

    expect(notes).toContain('Updated Electron and Biome');
    expect(notes).not.toContain('pull/');
    expect(notes).not.toContain('9021');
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

  it('should keep the PR of a non-conventional commit whose description the model rewrites', async () => {
    combineResponse = () => 'Updated Electron and Biome';
    rewriteDescriptions = true;

    const notes = await render(undefined, undefined, [
      entry('Bump electron (#3)', { scope: 'deps' }),
      entry('Bump biome (#4)', { scope: 'deps-dev' }),
    ]);

    expect(notes).toContain(
      'Updated Electron and Biome (PRs [#3](https://github.com/o/r/pull/3), [#4](https://github.com/o/r/pull/4))',
    );
  });

  it('should add the combine instructions to the merge prompt', async () => {
    combineResponse = () => 'Aktualisiert';

    await render(undefined, undefined, entries, false, { combine: 'Write in German.' });

    expect(combineSystems[0]).toContain('Additional instructions:\nWrite in German.');
  });

  it('should leave entries alone when the option is false or only one entry is a dependency update', async () => {
    expect(await render(false)).toContain('update Biome');
    expect(await render(undefined, undefined, [entries[0], entries[1]])).toContain('update Electron');
    expect(combinePrompts).toEqual([]);
  });
});
