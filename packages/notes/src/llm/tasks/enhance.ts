import { removeDescriptionRefs, warn } from '@releasekit/core';
import type { ChangelogEntry } from '../../core/types.js';
import { LLM_DEFAULTS } from '../defaults.js';
import type { EnhanceContext, LLMProvider } from '../index.js';
import type { LLMMessage } from '../messages.js';
import { resolveSystemPrompt } from '../prompts.js';
import { INSTRUCTION_HIERARCHY, renderEntry } from './shared.js';

export function buildSystemPrompt(style: string | undefined): string {
  const styleText = style ? `- ${style}` : '- Use past tense ("Added feature" not "Add feature")';
  return `You are improving changelog entries for a software project.
Given a technical commit message, rewrite it as a clear, user-friendly changelog entry.

${INSTRUCTION_HIERARCHY}

Rules:
- Be concise (1-2 sentences max)
- Focus on user impact, not implementation details
- Don't use technical jargon unless necessary
- Don't write the entry's scope or breaking flag; both are shown next to it
- Write one paragraph, with no line breaks or lists
${styleText}

Output only the rewritten description, nothing else.`;
}

function buildUserPrompt(entry: ChangelogEntry): string {
  return renderEntry(entry, 0);
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The entry is one bullet whose label and section already show the scope and breaking flag, which models echo anyway. */
function toEntryText(content: string, { scope, breaking }: ChangelogEntry): string {
  const names = breaking ? ['breaking(?: change)?'] : [];
  if (scope) {
    names.push(
      scope
        .split(',')
        .map((token) => escapeRegExp(token.trim()))
        .join(',\\s*'),
    );
  }
  const text = content
    .split('\n')
    .map((line) => line.trim().replace(/^[-*]\s+/, ''))
    .filter(Boolean)
    .join(' ');
  if (names.length === 0) {
    return text;
  }
  const flag = '(?: ?\\(breaking(?: change)?\\)|!)?';
  const label = `(?:${names.join('|')})${flag}`;
  return text.replace(new RegExp(`^(?:(?:\\*\\*${label}(?::\\*\\*|\\*\\*${flag}:)|${label}:)(?:\\s+|$))+`, 'i'), '');
}

export async function enhanceEntry(
  provider: LLMProvider,
  entry: ChangelogEntry,
  context: EnhanceContext,
): Promise<string> {
  const systemPrompt = resolveSystemPrompt('enhance', buildSystemPrompt(context.style), context.prompts);

  const messages: LLMMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: buildUserPrompt(entry) },
  ];

  const result = await provider.complete(messages);
  return toEntryText(result.content, entry) || entry.description;
}

export async function enhanceEntries(
  provider: LLMProvider,
  entries: ChangelogEntry[],
  context: EnhanceContext,
  concurrency: number = LLM_DEFAULTS.concurrency,
): Promise<ChangelogEntry[]> {
  const results: ChangelogEntry[] = [];
  let failures = 0;

  for (let i = 0; i < entries.length; i += concurrency) {
    const batch = entries.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (entry) => {
        try {
          const newDescription = await enhanceEntry(provider, entry, context);
          return {
            ...entry,
            description: removeDescriptionRefs(newDescription, [...(entry.issueIds ?? []), entry.prNumber]),
          };
        } catch {
          // Keep the raw entry so one failure doesn't sink the batch.
          failures++;
          return entry;
        }
      }),
    );
    results.push(...batchResults);
  }

  if (failures > 0) {
    warn(`LLM enhancement failed for ${failures} of ${entries.length} entries; keeping their original text.`);
  }

  return results;
}
