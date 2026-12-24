import { beforeEach, describe, expect, it, vi } from 'vitest';
import { processInput } from '../../src/index.js';
import type { CompleteResult, LLMMessage } from '../../src/llm/messages.js';

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/llm/index.js')>()),
  createProvider: vi.fn(),
}));

const entry = (description: string, over: Record<string, unknown> = {}) => ({ type: 'chore', description, ...over });
const entries = [
  entry('update Electron', { prNumber: '#3', issueIds: ['#3', '#1'] }),
  entry('test the parser'),
  entry('update Biome (#4)'),
  entry('update Node, dropping 20', { breaking: true }),
];

const REFS =
  '(PRs [#3](https://github.com/o/r/pull/3), [#4](https://github.com/o/r/pull/4) · closes [#1](https://github.com/o/r/issues/1))';

let combineResponse: () => string;
let combinePrompts: string[];

beforeEach(async () => {
  combinePrompts = [];
  const { createProvider } = await import('../../src/llm/index.js');
  vi.mocked(createProvider).mockReturnValue({
    name: 'stub',
    capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
    async complete([system, user]: LLMMessage[]): Promise<CompleteResult> {
      const content = user?.content ?? '';
      if (system?.content.startsWith('You are combining')) {
        combinePrompts.push(content);
        return { content: combineResponse() };
      }
      const categorized = [...content.matchAll(/<entry index="(\d+)"[^>]*>\n(.*)/g)].map(([, index, description]) => ({
        index: Number(index),
        description,
        category: 'Developer',
        scope: description?.startsWith('update') ? 'Dependencies' : 'Testing',
        leadIn: description === 'update Electron' ? 'Desktop runtime' : null,
      }));
      return { content: JSON.stringify({ entries: categorized }) };
    },
  });
});

async function render(combineScopes: string[] | undefined, tasks = { enhance: true, categorize: true }) {
  const input = {
    changelogs: [
      {
        packageName: 'app',
        version: '1.1.0',
        previousVersion: 'v1.0.0',
        revisionRange: 'v1.0.0..HEAD',
        repoUrl: 'https://github.com/o/r',
        entries,
      },
    ],
  };
  const llm = {
    provider: 'openai' as const,
    model: 'stub',
    examples: 0,
    context: { pullRequests: false },
    retry: { maxAttempts: 1 },
    tasks,
    categories: [{ name: 'Developer', description: 'Internal changes', combineScopes }],
  };
  const result = await processInput(JSON.stringify(input), { changelog: false, releaseNotes: { llm } }, false);
  return result.releaseNotes?.app;
}

describe('combineScopes', () => {
  it.each([
    ['the combined enhance and categorize task', { enhance: true, categorize: true }],
    ['the categorize task alone', { enhance: false, categorize: true }],
  ])(
    'should merge entries with that scope into the first after %s, keeping refs and breaking entries',
    async (_, tasks) => {
      combineResponse = () => 'Updated Electron and Biome';

      const notes = await render(['dependencies'], tasks);

      expect(notes).toContain(
        '### Breaking\n\n- **Dependencies**: update Node, dropping 20\n\n' +
          `### Developer\n\n- **dependencies**: Updated Electron and Biome ${REFS}\n- **Testing**: test the parser`,
      );
      expect(notes).not.toContain('update Biome');
      expect(combinePrompts).toHaveLength(1);
      expect(combinePrompts[0]).not.toContain('dropping 20');
      expect(combinePrompts[0]).not.toContain('#4');
    },
  );

  it('should ask again when the reply is not one clean sentence', async () => {
    const replies = ['Here it is:\n\nUpdated Electron and Biome', 'Updated Electron and Biome in #4', 'Updated both'];
    combineResponse = () => replies.shift() ?? '';

    expect(await render(['Dependencies'])).toContain(`- **Dependencies**: Updated both ${REFS}`);
    expect(combinePrompts[0]).toContain('Desktop runtime: update Electron');
  });

  it.each([
    [
      'fails',
      () => {
        throw new Error('API down');
      },
    ],
    ['returns nothing', () => ' '],
  ])('should fall back to a count with every ref when the call %s', async (_, response) => {
    combineResponse = response;

    expect(await render(['Dependencies'])).toContain(`- **Dependencies**: 2 changes ${REFS}`);
  });

  it.each([
    ['no scope is configured', undefined],
    ['only one entry has the scope', ['Testing']],
  ])('should leave entries alone when %s', async (_, combineScopes) => {
    const notes = await render(combineScopes);

    expect(notes).toContain('update Electron');
    expect(notes).toContain('update Biome');
    expect(combinePrompts).toEqual([]);
  });
});
