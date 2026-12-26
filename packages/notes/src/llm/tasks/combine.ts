import { removeDescriptionRefs, warn } from '@releasekit/core';
import type { ChangelogEntry, EnhancedCategory, LLMPromptsConfig } from '../../core/types.js';
import { withCorrectiveRetry } from '../correctiveRetry.js';
import type { LLMProvider } from '../index.js';
import { resolveSystemPrompt } from '../prompts.js';
import { INSTRUCTION_HIERARCHY, renderEntries } from './shared.js';

function buildSystemPrompt(style: string | undefined, prompts: LLMPromptsConfig | undefined): string {
  return resolveSystemPrompt(
    'combine',
    `You are combining several changelog entries for a software project into one.
Write one sentence that covers all of them. Name each thing that changed once, even when several entries mention it.

${INSTRUCTION_HIERARCHY}

Rules:
- One line of plain text, with no list, label, or issue and pull request numbers, whatever the style below says
- Don't mention anything that isn't in the entries
- ${style || 'Use past tense ("Updated X" not "Update X")'}

Output only the sentence, nothing else.`,
    prompts,
  );
}

async function describe(
  provider: LLMProvider,
  entries: ChangelogEntry[],
  refs: string[],
  style: string | undefined,
  prompts: LLMPromptsConfig | undefined,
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
      { role: 'system', content: buildSystemPrompt(style, prompts) },
      { role: 'user', content: `Entries:\n${renderEntries(plain)}` },
    ],
  );
}

/** A commit that isn't conventional, such as Dependabot's default `Bump x (#9)`, keeps its PR in the description. */
function prNumberOf({ prNumber, description }: ChangelogEntry): string | undefined {
  return prNumber ?? /\(#(\d+)\)\.?$/.exec(description)?.[1];
}

async function combine(
  provider: LLMProvider,
  entries: [ChangelogEntry, ...ChangelogEntry[]],
  style: string | undefined,
  prompts: LLMPromptsConfig | undefined,
): Promise<ChangelogEntry> {
  const unique = (refs: Array<string | undefined>) => [
    ...new Set(refs.flatMap((ref) => (ref ? [`#${ref.replace(/^#/, '')}`] : []))),
  ];
  const ownPr = ({ prNumber, dependency }: ChangelogEntry) => prNumber ?? dependency?.prNumber;
  const prNumbers = unique(entries.map(ownPr));
  const refs = unique(entries.flatMap((entry) => [ownPr(entry), ...(entry.issueIds ?? [])]));
  const thanks = [...new Set(entries.flatMap((entry) => entry.descriptionSuffix ?? []))].join('');
  const description = await describe(provider, entries, refs, style, prompts);
  return {
    type: entries[0].type,
    scope: entries.find((entry) => entry.scope)?.scope,
    description,
    issueIds: refs,
    ...(prNumbers.length > 0 ? { prNumbers } : {}),
    ...(thanks ? { descriptionSuffix: thanks } : {}),
  };
}

const DEPENDENCY_SCOPE = /^(deps|dependencies|dependency|deps-dev)$/i;
const DEPENDENCY_BOT = /^(app\/)?(dependabot|renovate)(\[bot\])?$/i;

/**
 * Marks an entry that updates a dependency, going by its commit scope or a Dependabot or Renovate PR. A feature or
 * performance change isn't one, and nor is a human's fix, because a security patch shouldn't disappear into
 * "Updated lodash and others". Renovate's default `fix(deps):` commits are fixes by a bot, so they count.
 */
export function markDependencyEntry(entry: ChangelogEntry): ChangelogEntry {
  const bot = entry.context?.prs.some((pr) => DEPENDENCY_BOT.test(pr.author?.login ?? ''));
  const fix = entry.type === 'fixed' || /^fix/i.test(entry.originalType ?? '');
  if (entry.type === 'security' || entry.type === 'added' || /^(feat|perf)/i.test(entry.originalType ?? '')) {
    return entry;
  }
  if (fix && !bot) {
    return entry;
  }
  if (!((entry.scope && DEPENDENCY_SCOPE.test(entry.scope)) || bot)) {
    return entry;
  }
  // Kept now because enhancing can rewrite the description a non-conventional commit's PR number is read from.
  return { ...entry, dependency: { prNumber: prNumberOf(entry) } };
}

/** Replaces a category's dependency entries with a single entry, where the first one was. */
export async function combineDependencyEntries(
  provider: LLMProvider,
  categories: EnhancedCategory[],
  style: string | undefined,
  prompts: LLMPromptsConfig | undefined,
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
      combined = await combine(provider, [first, ...rest], style, prompts);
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
