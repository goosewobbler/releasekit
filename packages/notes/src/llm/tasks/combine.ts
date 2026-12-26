import { removeDescriptionRefs, warn } from '@releasekit/core';
import type { ChangelogEntry, EnhancedCategory } from '../../core/types.js';
import { withCorrectiveRetry } from '../correctiveRetry.js';
import type { LLMProvider } from '../index.js';
import { INSTRUCTION_HIERARCHY, renderEntries } from './shared.js';

function buildSystemPrompt(style: string | undefined): string {
  return `You are combining several changelog entries for a software project into one.
Write one sentence that covers all of them. Name each thing that changed once, even when several entries mention it.

${INSTRUCTION_HIERARCHY}

Rules:
- One line of plain text, with no list, label, or issue and pull request numbers, whatever the style below says
- Don't mention anything that isn't in the entries
- ${style || 'Use past tense ("Updated X" not "Update X")'}

Output only the sentence, nothing else.`;
}

async function describe(
  provider: LLMProvider,
  entries: ChangelogEntry[],
  refs: string[],
  style: string | undefined,
): Promise<string> {
  // Without PR bodies, which can overflow a small model's context on a long list, or refs, which it would repeat.
  const plain = entries.map(({ context: _, ...entry }) => ({
    ...entry,
    description: removeDescriptionRefs(entry.description, refs),
  }));
  return withCorrectiveRetry(
    (messages) => provider.complete(messages),
    ({ content }) => {
      const reply = content.trim();
      if (!reply || reply.includes('\n') || removeDescriptionRefs(reply, refs) !== reply) {
        return { valid: false, error: 'Expected one line of text with no issue or pull request numbers' };
      }
      return { valid: true, value: reply };
    },
    (_, error) => [{ role: 'user', content: `${error}. Output only the sentence.` }],
    [
      { role: 'system', content: buildSystemPrompt(style) },
      { role: 'user', content: `Entries:\n${renderEntries(plain)}` },
    ],
  );
}

async function combine(
  provider: LLMProvider,
  entries: [ChangelogEntry, ...ChangelogEntry[]],
  style: string | undefined,
): Promise<ChangelogEntry> {
  const unique = (refs: Array<string | undefined>) => [
    ...new Set(refs.flatMap((ref) => (ref ? [`#${ref.replace(/^#/, '')}`] : []))),
  ];
  const prNumbers = unique(entries.map((entry) => entry.prNumber));
  const refs = unique(entries.flatMap((entry) => [entry.prNumber, ...(entry.issueIds ?? [])]));
  const thanks = [...new Set(entries.flatMap((entry) => entry.descriptionSuffix ?? []))].join('');
  const { type, scope } = entries[0];
  const description = await describe(provider, entries, refs, style);
  return {
    type,
    // The model chose each scope, so one that isn't shared would label the line with a single dependency.
    scope: entries.every((entry) => entry.scope === scope) ? scope : undefined,
    description,
    issueIds: refs,
    ...(prNumbers.length > 0 ? { prNumbers } : {}),
    ...(thanks ? { descriptionSuffix: thanks } : {}),
  };
}

const DEPENDENCY_SCOPE = /^(deps|dependencies|dependency|deps-dev)$/i;
const DEPENDENCY_BOT = /^(app\/)?(dependabot|renovate)(\[bot\])?$/i;

/**
 * Marks an entry that updates a dependency, going by its commit scope or a Dependabot or Renovate PR. A feature,
 * performance change or revert isn't one, and nor is a human's fix, because a security patch shouldn't disappear into
 * "Updated lodash and others". Renovate's default `fix(deps):` commits are fixes by a bot, so they count.
 */
export function markDependencyEntry(entry: ChangelogEntry): ChangelogEntry {
  const bot = entry.context?.prs.some((pr) => DEPENDENCY_BOT.test(pr.author?.login ?? ''));
  const fix = entry.type === 'fixed' || /^fix/i.test(entry.originalType ?? '');
  if (['security', 'added', 'removed'].includes(entry.type) || /^(feat|perf)/i.test(entry.originalType ?? '')) {
    return entry;
  }
  if (fix && !bot) {
    return entry;
  }
  if (!((entry.scope && DEPENDENCY_SCOPE.test(entry.scope)) || bot)) {
    return entry;
  }
  return { ...entry, dependency: true };
}

/** Replaces a category's dependency entries with a single entry, where the first one was. */
export async function combineDependencyEntries(
  provider: LLMProvider,
  categories: EnhancedCategory[],
  style: string | undefined,
): Promise<EnhancedCategory[]> {
  const result: EnhancedCategory[] = [];
  for (const category of categories) {
    // Breaking entries move to their own section, and the model gave a lead-in to the ones it found notable.
    const matches = category.entries.filter((e) => e.dependency && !e.breaking && !e.leadIn);
    const [first, ...rest] = matches;
    if (!first || rest.length === 0) {
      result.push(category);
      continue;
    }
    let combined: ChangelogEntry;
    try {
      combined = await combine(provider, [first, ...rest], style);
    } catch (error) {
      warn(
        `LLM couldn't describe ${matches.length} dependency entries in ${category.name}, so they stay separate: ${error instanceof Error ? error.message : String(error)}.`,
      );
      result.push(category);
      continue;
    }
    result.push({
      ...category,
      entries: category.entries.flatMap((e) => {
        if (e === first) {
          return [combined];
        }
        return matches.includes(e) ? [] : [e];
      }),
    });
  }
  return result;
}
