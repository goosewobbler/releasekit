import { describe, expect, it } from 'vitest';
import type { ChangelogEntry, CompleteOptions } from '../../src/core/types.js';
import type { CompleteResult, LLMMessage } from '../../src/llm/messages.js';
import type { LLMProvider } from '../../src/llm/provider.js';
import { categorizeEntries } from '../../src/llm/tasks/categorize.js';
import { enhanceEntries, enhanceEntry } from '../../src/llm/tasks/enhance.js';
import { enhanceAndCategorize } from '../../src/llm/tasks/enhance-and-categorize.js';
import { generateReleaseNotes } from '../../src/llm/tasks/release-notes.js';
import { summarizeEntries } from '../../src/llm/tasks/summarize.js';

function makeMockProvider(
  response: string | ((messages: LLMMessage[]) => string),
): LLMProvider & { callCount: number } {
  let callCount = 0;
  return {
    name: 'mock',
    capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
    get callCount() {
      return callCount;
    },
    async complete(messages: LLMMessage[]): Promise<CompleteResult> {
      callCount++;
      const content = typeof response === 'function' ? response(messages) : response;
      try {
        const structured = JSON.parse(content);
        return { content, structured };
      } catch {
        return { content };
      }
    },
  };
}

function makeFailingProvider(after = 0): LLMProvider {
  let calls = 0;
  return {
    name: 'mock-failing',
    capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
    async complete(): Promise<CompleteResult> {
      calls++;
      if (calls > after) {
        throw new Error('provider error');
      }
      return { content: 'ok' };
    },
  };
}

const sampleEntries: ChangelogEntry[] = [
  { type: 'added', description: 'Add streaming support', scope: 'api' },
  { type: 'fixed', description: 'Fix null pointer in parser' },
  { type: 'changed', description: 'Refactor config loading' },
];

const llmContext = { packageName: 'my-lib', version: '2.0.0', previousVersion: '1.0.0' };

describe('enhanceEntry()', () => {
  it('should return the provider response as the new description', async () => {
    const provider = makeMockProvider('Add real-time streaming to the API');
    const entry = sampleEntries[0];
    if (!entry) {
      throw new Error('No sample entry');
    }
    const result = await enhanceEntry(provider, entry, llmContext);
    expect(result).toBe('Add real-time streaming to the API');
  });

  it('should trim whitespace from the response', async () => {
    const provider = makeMockProvider('  trimmed  ');
    const entry = sampleEntries[0];
    if (!entry) {
      throw new Error('No sample entry');
    }
    const result = await enhanceEntry(provider, entry, llmContext);
    expect(result).toBe('trimmed');
  });

  it('should call the provider exactly once', async () => {
    const provider = makeMockProvider('response');
    const entry = sampleEntries[0];
    if (!entry) {
      throw new Error('No sample entry');
    }
    await enhanceEntry(provider, entry, llmContext);
    expect(provider.callCount).toBe(1);
  });
});

describe('enhanceEntry() output shape', () => {
  const entry: ChangelogEntry = {
    type: 'added',
    description: 'capture console',
    scope: 'electrobun,native-utils',
    breaking: true,
  };

  it.each([
    '**electrobun,native-utils**: Console capture is opt-in',
    '**electrobun, native-utils (breaking):** Console capture is opt-in',
    '**electrobun,native-utils** (breaking change): Console capture is opt-in',
    '- electrobun,native-utils: Console capture is opt-in',
    'electrobun,native-utils!: Console capture is opt-in',
    '**Breaking:** Console capture is opt-in',
    '**electrobun,native-utils**: **Breaking:** Console capture is opt-in',
  ])('should drop the label the model echoed in %j', async (content) => {
    expect(await enhanceEntry(makeMockProvider(content), entry, llmContext)).toBe('Console capture is opt-in');
  });

  it.each([
    ["a word that isn't the entry's label", {}, 'Linux: console capture is opt-in'],
    ['an identifier that starts with the scope', { scope: 'node' }, 'node:fs imports now resolve'],
    ['a bold phrase that starts with the scope', { scope: 'api' }, '**api: retries** now back off'],
    ["a breaking marker the entry isn't flagged with", { breaking: false }, '**Breaking:** the callback is gone'],
  ])('should keep %s', async (_, fields, content) => {
    expect(await enhanceEntry(makeMockProvider(content), { ...entry, ...fields }, llmContext)).toBe(content);
  });

  it('should fold several paragraphs into one line', async () => {
    const provider = makeMockProvider('Console capture is opt-in.\n\nMigration: set `capture`.\n');
    expect(await enhanceEntry(provider, entry, llmContext)).toBe(
      'Console capture is opt-in. Migration: set `capture`.',
    );
  });

  it('should keep the original description when only a label comes back', async () => {
    expect(await enhanceEntry(makeMockProvider('**Breaking:**'), entry, llmContext)).toBe('capture console');
  });
});

describe('enhanceEntries()', () => {
  it('should enhance all entries', async () => {
    const provider = makeMockProvider('Enhanced description');
    const result = await enhanceEntries(provider, sampleEntries, llmContext);

    expect(result).toHaveLength(3);
    expect(result.every((e) => e.description === 'Enhanced description')).toBe(true);
  });

  it('should preserve other entry fields (type, scope, issueIds)', async () => {
    const provider = makeMockProvider('New description');
    const result = await enhanceEntries(provider, sampleEntries, llmContext);

    expect(result[0]?.type).toBe('added');
    expect(result[0]?.scope).toBe('api');
    expect(result[1]?.type).toBe('fixed');
  });

  it('should fall back to original entry when enhancement fails', async () => {
    const provider = makeFailingProvider(0);
    const result = await enhanceEntries(provider, sampleEntries, llmContext);

    expect(result).toHaveLength(3);
    expect(result[0]?.description).toBe('Add streaming support');
  });

  it('should process entries in concurrent batches (all entries complete)', async () => {
    const provider = makeMockProvider('done');
    const manyEntries: ChangelogEntry[] = Array.from({ length: 7 }, (_, i) => ({
      type: 'added' as const,
      description: `Entry ${i}`,
    }));

    const result = await enhanceEntries(provider, manyEntries, llmContext, 3);
    expect(result).toHaveLength(7);
    expect(provider.callCount).toBe(7);
  });

  it('should not let a failure in one batch entry block the rest of the batch', async () => {
    let calls = 0;
    const provider: LLMProvider = {
      name: 'mixed',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(): Promise<CompleteResult> {
        calls++;
        if (calls === 2) {
          throw new Error('second entry fails');
        }
        return { content: 'ok' };
      },
    };

    const result = await enhanceEntries(provider, sampleEntries, llmContext);
    expect(result).toHaveLength(3);
    expect(result[0]?.description).toBe('ok');
    expect(result[1]?.description).toBe('Fix null pointer in parser');
    expect(result[2]?.description).toBe('ok');
  });
});

describe('summarizeEntries()', () => {
  it('should return the provider response as the summary', async () => {
    const provider = makeMockProvider('Major release with streaming and fixes.');
    const result = await summarizeEntries(provider, sampleEntries, llmContext);
    expect(result).toBe('Major release with streaming and fixes.');
  });

  it('should make exactly one provider call', async () => {
    const provider = makeMockProvider('summary');
    await summarizeEntries(provider, sampleEntries, llmContext);
    expect(provider.callCount).toBe(1);
  });
});

describe('categorizeEntries()', () => {
  it('should parse valid JSON response into categories', async () => {
    const jsonResponse = JSON.stringify({
      entries: [
        { index: 0, category: 'New Features', scope: null },
        { index: 1, category: 'Bug Fixes', scope: null },
        { index: 2, category: 'Bug Fixes', scope: null },
      ],
    });
    const provider = makeMockProvider(jsonResponse);
    const result = await categorizeEntries(provider, sampleEntries, llmContext);

    expect(result).toHaveLength(2);
    const features = result.find((c) => c.category === 'New Features');
    expect(features?.entries).toHaveLength(1);
    expect(features?.entries[0]?.description).toBe('Add streaming support');

    const bugs = result.find((c) => c.category === 'Bug Fixes');
    expect(bugs?.entries).toHaveLength(2);
  });

  it('should return empty array for empty entries', async () => {
    const provider = makeMockProvider(JSON.stringify({ entries: [] }));
    const result = await categorizeEntries(provider, [], llmContext);
    expect(result).toHaveLength(0);
    expect(provider.callCount).toBe(0);
  });

  it('should clear existing scopes from entries before categorization', async () => {
    const entriesWithScopes: ChangelogEntry[] = [
      { type: 'added', description: 'Add feature', scope: 'version' },
      { type: 'fixed', description: 'Fix bug', scope: 'notes' },
    ];
    const provider = makeMockProvider(
      JSON.stringify({
        entries: [
          { index: 0, category: 'General', scope: null },
          { index: 1, category: 'General', scope: null },
        ],
      }),
    );
    const result = await categorizeEntries(provider, entriesWithScopes, llmContext);

    expect(result[0]?.entries[0]?.scope).toBeUndefined();
    expect(result[0]?.entries[1]?.scope).toBeUndefined();
  });

  it('should apply invalidScopeAction (default remove) without triggering an LLM retry', async () => {
    const entries: ChangelogEntry[] = [
      { type: 'added', description: 'Update CI config' },
      { type: 'fixed', description: 'Fix deps' },
    ];

    let callCount = 0;
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(): Promise<CompleteResult> {
        callCount++;
        const content = JSON.stringify({
          entries: [
            { index: 0, category: 'Developer', scope: 'CI' },
            { index: 1, category: 'Developer', scope: 'InvalidScope' },
          ],
        });
        return { content, structured: JSON.parse(content) };
      },
    };

    const result = await categorizeEntries(provider, entries, {
      ...llmContext,
      categories: [{ name: 'Developer', description: 'Internal', scopes: ['CI', 'Dependencies'] }],
      scopes: { mode: 'restricted' },
    });

    const dev = result.find((c) => c.category === 'Developer');
    expect(dev?.entries[0]?.scope).toBe('CI');
    expect(dev?.entries[1]?.scope).toBeUndefined();
    expect(callCount).toBe(1);
  });

  it('should strip all scopes when scope mode is none', async () => {
    const entries: ChangelogEntry[] = [{ type: 'added', description: 'Update CI' }];

    const provider = makeMockProvider(JSON.stringify({ entries: [{ index: 0, category: 'Developer', scope: null }] }));

    const result = await categorizeEntries(provider, entries, {
      ...llmContext,
      categories: [{ name: 'Developer', description: 'Internal', scopes: ['CI'] }],
      scopes: { mode: 'none' },
    });

    expect(result[0]?.entries[0]?.scope).toBeUndefined();
  });

  it('should pass prompt instructions to the provider in the system message', async () => {
    let capturedMessages: LLMMessage[] = [];
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        capturedMessages = messages;
        const content = JSON.stringify({ entries: [{ index: 0, category: 'General', scope: null }] });
        return { content, structured: JSON.parse(content) };
      },
    };

    await categorizeEntries(provider, [{ type: 'added', description: 'Test' }], {
      ...llmContext,
      prompts: { instructions: { categorize: 'Always use the Developer category.' } },
    });

    const systemMsg = capturedMessages.find((m) => m.role === 'system');
    expect(systemMsg?.content).toContain('Always use the Developer category.');
  });

  it('should apply scopes from LLM response when provided', async () => {
    const entriesWithoutScopes: ChangelogEntry[] = [
      { type: 'added', description: 'Update dependencies' },
      { type: 'fixed', description: 'Fix bug' },
    ];
    const provider = makeMockProvider(
      JSON.stringify({
        entries: [
          { index: 0, category: 'Developer', scope: 'Dependencies' },
          { index: 1, category: 'Fixed', scope: null },
        ],
      }),
    );

    const result = await categorizeEntries(provider, entriesWithoutScopes, {
      ...llmContext,
      categories: [
        { name: 'Developer', description: 'Internal changes', scopes: ['Dependencies', 'CI'] },
        { name: 'Fixed', description: 'Bug fixes' },
      ],
    });

    const devCategory = result.find((c) => c.category === 'Developer');
    expect(devCategory?.entries[0]?.scope).toBe('Dependencies');

    const fixedCategory = result.find((c) => c.category === 'Fixed');
    expect(fixedCategory?.entries[0]?.scope).toBeUndefined();
  });

  it('should return General fallback when corrective retry is exhausted on persistent invalid JSON', async () => {
    const provider = makeMockProvider('not valid json at all');
    const result = await categorizeEntries(provider, sampleEntries, llmContext);
    expect(result).toHaveLength(1);
    expect(result[0]?.category).toBe('General');
    // Scopes are stripped in the fallback path - they were never LLM-validated.
    expect(result[0]?.entries[0]?.scope).toBeUndefined();
    expect(result[0]?.entries[0]?.description).toBe('Add streaming support');
  });

  it('should use free-form category prompt when categories is an empty array', async () => {
    let capturedMessages: LLMMessage[] = [];
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        capturedMessages = messages;
        const content = JSON.stringify({ entries: [{ index: 0, category: 'New Features', scope: null }] });
        return { content };
      },
    };

    await categorizeEntries(provider, [{ type: 'added', description: 'Add feature' }], {
      ...llmContext,
      categories: [],
    });

    const systemMsg = capturedMessages.find((m) => m.role === 'system');
    expect(systemMsg?.content).not.toContain('use ONLY these exact names');
    expect(systemMsg?.content).toContain('Group into meaningful categories');
  });
});

describe('enhanceAndCategorize()', () => {
  it('should parse valid response into enhanced entries and categories', async () => {
    const response = JSON.stringify({
      entries: [
        {
          index: 0,
          description: 'Added real-time streaming to the API',
          category: 'New',
          scope: null,
          leadIn: null,
        },
        { index: 1, description: 'Fixed null pointer in parser', category: 'Fixed', scope: null, leadIn: null },
        {
          index: 2,
          description: 'Refactored config loading',
          category: 'Developer',
          scope: 'Code Quality',
          leadIn: null,
        },
      ],
    });
    const provider = makeMockProvider(response);
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(result.enhancedEntries).toHaveLength(3);
    expect(result.enhancedEntries[0]?.description).toBe('Added real-time streaming to the API');
    expect(result.enhancedEntries[2]?.scope).toBe('Code Quality');

    expect(result.categories).toHaveLength(3);
    expect(result.categories.find((c) => c.category === 'New')?.entries).toHaveLength(1);
    expect(result.categories.find((c) => c.category === 'Fixed')?.entries).toHaveLength(1);
    expect(result.categories.find((c) => c.category === 'Developer')?.entries).toHaveLength(1);
  });

  it('should make exactly one provider call for valid response', async () => {
    const response = JSON.stringify({
      entries: [
        { index: 0, description: 'a', category: 'General', scope: null, leadIn: null },
        { index: 1, description: 'b', category: 'General', scope: null, leadIn: null },
        { index: 2, description: 'c', category: 'General', scope: null, leadIn: null },
      ],
    });
    const provider = makeMockProvider(response);
    await enhanceAndCategorize(provider, sampleEntries, llmContext);
    expect(provider.callCount).toBe(1);
  });

  it('should preserve original entry fields (type, issueIds)', async () => {
    const response = JSON.stringify({
      entries: [
        { index: 0, description: 'New desc', category: 'New', scope: null, leadIn: null },
        { index: 1, description: 'Fixed desc', category: 'Fixed', scope: null, leadIn: null },
        { index: 2, description: 'Changed desc', category: 'Changed', scope: null, leadIn: null },
      ],
    });
    const provider = makeMockProvider(response);
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(result.enhancedEntries[0]?.type).toBe('added');
    expect(result.enhancedEntries[1]?.type).toBe('fixed');
    expect(result.enhancedEntries[2]?.type).toBe('changed');
  });

  it('should clear scope when LLM returns null scope', async () => {
    const response = JSON.stringify({
      entries: [
        { index: 0, description: 'New desc', category: 'New', scope: null, leadIn: null },
        { index: 1, description: 'Fixed desc', category: 'Fixed', scope: null, leadIn: null },
        { index: 2, description: 'Changed desc', category: 'Changed', scope: null, leadIn: null },
      ],
    });
    const provider = makeMockProvider(response);
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(result.enhancedEntries[0]?.scope).toBeUndefined();
  });

  it('should populate leadIn when provided by the LLM', async () => {
    const response = JSON.stringify({
      entries: [
        {
          index: 0,
          description: 'Real-time streaming to the API',
          category: 'New',
          scope: null,
          leadIn: 'Streaming API',
        },
        { index: 1, description: 'Fixed null pointer', category: 'Fixed', scope: null, leadIn: null },
        { index: 2, description: 'Refactored config', category: 'Changed', scope: null, leadIn: null },
      ],
    });
    const provider = makeMockProvider(response);
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(result.enhancedEntries[0]?.leadIn).toBe('Streaming API');
    expect(result.enhancedEntries[1]?.leadIn).toBeUndefined();
  });

  it('should return empty results for empty entries', async () => {
    const provider = makeMockProvider('{}');
    const result = await enhanceAndCategorize(provider, [], llmContext);
    expect(result.enhancedEntries).toHaveLength(0);
    expect(result.categories).toHaveLength(0);
    expect(provider.callCount).toBe(0);
  });

  it('should retry on invalid JSON and succeed on subsequent attempt', async () => {
    let callCount = 0;
    const validResponse = JSON.stringify({
      entries: [
        { index: 0, description: 'Success after retry', category: 'New', scope: null, leadIn: null },
        { index: 1, description: 'Fixed', category: 'Fixed', scope: null, leadIn: null },
        { index: 2, description: 'Changed', category: 'Changed', scope: null, leadIn: null },
      ],
    });
    const provider: LLMProvider & { callCount: number } = {
      name: 'mock-retry',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      get callCount() {
        return callCount;
      },
      async complete(): Promise<CompleteResult> {
        callCount++;
        if (callCount < 3) {
          return { content: 'invalid json { missing' };
        }
        return { content: validResponse, structured: JSON.parse(validResponse) };
      },
    };

    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(provider.callCount).toBe(3);
    expect(result.enhancedEntries[0]?.description).toBe('Success after retry');
    expect(result.categories).toHaveLength(3);
  });

  it('should return General fallback when all corrective retry attempts fail', async () => {
    const provider = makeMockProvider('always invalid json');
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);
    // Scopes and leadIns are stripped in the fallback path - they were never LLM-validated.
    expect(result.enhancedEntries[0]?.description).toBe('Add streaming support');
    expect(result.enhancedEntries[0]?.scope).toBeUndefined();
    expect(result.categories).toHaveLength(1);
    expect(result.categories[0]?.category).toBe('General');
    expect(provider.callCount).toBe(3); // 1 initial + 2 corrective
  });

  it('should send a response with an extra entry back for correction instead of truncating it', async () => {
    const valid = [
      { index: 0, description: 'Enhanced A', category: 'New', scope: null, leadIn: null },
      { index: 1, description: 'Enhanced B', category: 'Fixed', scope: null, leadIn: null },
      { index: 2, description: 'Enhanced C', category: 'Changed', scope: null, leadIn: null },
    ];
    const responses = [
      [
        valid[0],
        { index: 3, description: 'Spurious extra', category: 'New', scope: null, leadIn: null },
        ...valid.slice(1),
      ],
      valid,
    ];
    const messagesSeen: LLMMessage[][] = [];
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        messagesSeen.push(messages);
        const content = JSON.stringify({ entries: responses[messagesSeen.length - 1] });
        return { content, structured: JSON.parse(content) };
      },
    };

    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);

    expect(messagesSeen).toHaveLength(2);
    expect(messagesSeen[1]?.at(-1)?.content).toContain('unknown index 3');
    expect(result.enhancedEntries.map((e) => e.description)).toEqual(['Enhanced A', 'Enhanced B', 'Enhanced C']);
  });

  it('should throw when provider errors on all attempts', async () => {
    const provider = makeFailingProvider(0);
    await expect(enhanceAndCategorize(provider, sampleEntries, llmContext)).rejects.toThrow();
  });

  it('should chunk a large release into bounded ~30-entry batches and merge same-named categories', async () => {
    const many: ChangelogEntry[] = Array.from({ length: 35 }, (_, i) => ({ type: 'added', description: `Entry ${i}` }));
    // Echo back one 'General' entry per input entry in the chunk (counted from the rendered prompt).
    const chunkSizes: number[] = [];
    let callCount = 0;
    const provider: LLMProvider & { callCount: number } = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      get callCount() {
        return callCount;
      },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        callCount++;
        const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';
        const count = (userMsg.match(/<entry /g) ?? []).length;
        chunkSizes.push(count);
        const entries = Array.from({ length: count }, (_, index) => ({
          index,
          description: 'ok',
          category: 'General',
          scope: null,
          leadIn: null,
        }));
        const content = JSON.stringify({ entries });
        return { content, structured: JSON.parse(content) };
      },
    };

    const result = await enhanceAndCategorize(provider, many, llmContext);

    expect(provider.callCount).toBe(2);
    expect(chunkSizes).toEqual([30, 5]);
    expect(result.enhancedEntries).toHaveLength(35);
    expect(result.categories).toHaveLength(1);
    expect(result.categories[0]?.category).toBe('General');
    expect(result.categories[0]?.entries).toHaveLength(35);
  });

  it('should isolate a failing chunk to a General fallback without discarding good chunks', async () => {
    const many: ChangelogEntry[] = Array.from({ length: 35 }, (_, i) => ({ type: 'added', description: `Entry ${i}` }));
    let callCount = 0;
    const provider: LLMProvider & { callCount: number } = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      get callCount() {
        return callCount;
      },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        callCount++;
        const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';
        const count = (userMsg.match(/<entry /g) ?? []).length;
        // First chunk (30 entries) succeeds; the small tail chunk (5) never validates → its fallback.
        if (count === 30) {
          const entries = Array.from({ length: 30 }, (_, index) => ({
            index,
            description: 'ok',
            category: 'New',
            scope: null,
            leadIn: null,
          }));
          const content = JSON.stringify({ entries });
          return { content, structured: JSON.parse(content) };
        }
        return { content: 'invalid json' };
      },
    };

    const result = await enhanceAndCategorize(provider, many, llmContext);

    // chunk 1: one valid call. chunk 2: 1 initial + 2 corrective, all invalid → General fallback.
    expect(provider.callCount).toBe(4);
    expect(result.enhancedEntries).toHaveLength(35);
    expect(result.categories.find((c) => c.category === 'New')?.entries).toHaveLength(30);
    expect(result.categories.find((c) => c.category === 'General')?.entries).toHaveLength(5);
  });

  it('should preserve entry order across chunk boundaries', async () => {
    const many: ChangelogEntry[] = Array.from({ length: 35 }, (_, i) => ({ type: 'added', description: `Entry ${i}` }));
    // Emit a monotonically increasing marker per entry across chunks; a cross-chunk reorder breaks the sequence.
    let emitted = 0;
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        const userMsg = messages.find((m) => m.role === 'user')?.content ?? '';
        const count = (userMsg.match(/<entry /g) ?? []).length;
        const entries = Array.from({ length: count }, (_, index) => ({
          index,
          description: `enhanced-${emitted++}`,
          category: 'General',
          scope: null,
          leadIn: null,
        }));
        const content = JSON.stringify({ entries });
        return { content, structured: JSON.parse(content) };
      },
    };

    const result = await enhanceAndCategorize(provider, many, llmContext);

    expect(result.enhancedEntries.map((e) => e.description)).toEqual(
      Array.from({ length: 35 }, (_, i) => `enhanced-${i}`),
    );
  });

  it('should apply invalidScopeAction to disallowed scopes without retrying the LLM', async () => {
    const response = JSON.stringify({
      entries: [
        { index: 0, description: 'Updated CI', category: 'Developer', scope: 'CI', leadIn: null },
        { index: 1, description: 'Fixed bug', category: 'Fixed', scope: 'InvalidScope', leadIn: null },
        { index: 2, description: 'Refactored', category: 'Developer', scope: 'Code Quality', leadIn: null },
      ],
    });

    let callCount = 0;
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(): Promise<CompleteResult> {
        callCount++;
        return { content: response, structured: JSON.parse(response) };
      },
    };

    const result = await enhanceAndCategorize(provider, sampleEntries, {
      ...llmContext,
      categories: [
        { name: 'Developer', description: 'Internal', scopes: ['CI', 'Dependencies'] },
        { name: 'Fixed', description: 'Bug fixes' },
      ],
      scopes: { mode: 'restricted' },
    });

    expect(result.enhancedEntries[0]?.scope).toBe('CI');
    // 'InvalidScope' and 'Code Quality' both fall outside the allowed set; default action `remove`.
    expect(result.enhancedEntries[1]?.scope).toBeUndefined();
    expect(result.enhancedEntries[2]?.scope).toBeUndefined();
    expect(callCount).toBe(1);
  });

  it('should pass prompt instructions to the provider in the system message', async () => {
    let capturedMessages: LLMMessage[] = [];
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        capturedMessages = messages;
        const content = JSON.stringify({
          entries: [
            { index: 0, description: 'a', category: 'General', scope: null, leadIn: null },
            { index: 1, description: 'b', category: 'General', scope: null, leadIn: null },
            { index: 2, description: 'c', category: 'General', scope: null, leadIn: null },
          ],
        });
        return { content, structured: JSON.parse(content) };
      },
    };

    await enhanceAndCategorize(provider, sampleEntries, {
      ...llmContext,
      prompts: { instructions: { enhanceAndCategorize: 'Focus on user impact.' } },
    });

    const systemMsg = capturedMessages.find((m) => m.role === 'system');
    expect(systemMsg?.content).toContain('Focus on user impact.');
  });

  it('should return General fallback when response has fewer entries than input', async () => {
    // Missing indexes exhaust corrective retries → fallback.
    const response = JSON.stringify({
      entries: [{ index: 0, description: 'Only first', category: 'New', scope: null, leadIn: null }],
    });

    const provider = makeMockProvider(response);
    const result = await enhanceAndCategorize(provider, sampleEntries, llmContext);
    expect(result.enhancedEntries[0]?.description).toBe('Add streaming support');
    expect(result.enhancedEntries[0]?.scope).toBeUndefined();
    expect(result.categories[0]?.category).toBe('General');
  });

  it('should use free-form category prompt when categories is an empty array', async () => {
    let capturedMessages: LLMMessage[] = [];
    const provider: LLMProvider = {
      name: 'mock',
      capabilities: { systemRole: true, structuredOutputs: false, toolUse: false },
      async complete(messages: LLMMessage[]): Promise<CompleteResult> {
        capturedMessages = messages;
        const content = JSON.stringify({
          entries: [{ index: 0, description: 'Added feature', category: 'New', scope: null, leadIn: null }],
        });
        return { content };
      },
    };

    await enhanceAndCategorize(provider, [{ type: 'added', description: 'Add feature' }], {
      ...llmContext,
      categories: [],
    });

    const systemMsg = capturedMessages.find((m) => m.role === 'system');
    expect(systemMsg?.content).not.toContain('use ONLY these exact names');
    expect(systemMsg?.content).toContain('Group into meaningful categories');
  });
});

describe('generateReleaseNotes()', () => {
  it('should return the provider response', async () => {
    const notes = 'This release adds streaming support and fixes a critical bug.';
    const provider = makeMockProvider(notes);
    const context = { ...llmContext, date: '2026-01-15' };
    const result = await generateReleaseNotes(provider, sampleEntries, context);
    expect(result).toBe(notes);
  });

  it('should make exactly one provider call', async () => {
    const provider = makeMockProvider('notes');
    await generateReleaseNotes(provider, sampleEntries, { ...llmContext, date: '2026-01-15' });
    expect(provider.callCount).toBe(1);
  });
});

describe('capabilities: schema options gating', () => {
  const threeEntryResponse = JSON.stringify({
    entries: [
      { index: 0, description: 'a', category: 'General', scope: null, leadIn: null },
      { index: 1, description: 'b', category: 'General', scope: null, leadIn: null },
      { index: 2, description: 'c', category: 'General', scope: null, leadIn: null },
    ],
  });

  const threeEntryCategorizeResponse = JSON.stringify({
    entries: [
      { index: 0, category: 'General', scope: null },
      { index: 1, category: 'General', scope: null },
      { index: 2, category: 'General', scope: null },
    ],
  });

  function makeCapabilityProvider(
    structuredOutputs: boolean,
    response: string,
    onComplete?: (options: CompleteOptions | undefined) => void,
  ): LLMProvider {
    return {
      name: 'cap-mock',
      capabilities: { systemRole: true, structuredOutputs, toolUse: false },
      async complete(_messages: LLMMessage[], options?: CompleteOptions): Promise<CompleteResult> {
        onComplete?.(options);
        const structured = JSON.parse(response);
        return { content: response, structured };
      },
    };
  }

  it('should pass schema and toolName to enhanceAndCategorize when structuredOutputs is true', async () => {
    let captured: CompleteOptions | undefined;
    const provider = makeCapabilityProvider(true, threeEntryResponse, (o) => (captured = o));
    await enhanceAndCategorize(provider, sampleEntries, llmContext);
    expect(captured?.schema).toBeDefined();
    expect(captured?.toolName).toBe('emit_release_notes');
  });

  it('should omit schema options from enhanceAndCategorize when structuredOutputs is false', async () => {
    let captured: CompleteOptions | undefined;
    const provider = makeCapabilityProvider(false, threeEntryResponse, (o) => (captured = o));
    await enhanceAndCategorize(provider, sampleEntries, llmContext);
    expect(captured).toBeUndefined();
  });

  it('should pass schema and toolName to categorizeEntries when structuredOutputs is true', async () => {
    let captured: CompleteOptions | undefined;
    const provider = makeCapabilityProvider(true, threeEntryCategorizeResponse, (o) => (captured = o));
    await categorizeEntries(provider, sampleEntries, llmContext);
    expect(captured?.schema).toBeDefined();
    expect(captured?.toolName).toBe('categorize_entries');
  });

  it('should omit schema options from categorizeEntries when structuredOutputs is false', async () => {
    let captured: CompleteOptions | undefined;
    const provider = makeCapabilityProvider(false, threeEntryCategorizeResponse, (o) => (captured = o));
    await categorizeEntries(provider, sampleEntries, llmContext);
    expect(captured).toBeUndefined();
  });
});
