import { minimatch } from 'minimatch';
import { parseIssueNumbers } from '../llm/context/prFetcher.js';
import type { ChangelogEntry, ContributorsConfig, PRContext, TemplateContext } from './types.js';

// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional template-placeholder syntax
const DEFAULT_THANKS_TEXT = ', thank you ${author}';
const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

export function ownPrNumber(entry: ChangelogEntry): number | undefined {
  return entry.prNumber ? parseIssueNumbers([entry.prNumber])[0] : undefined;
}

function isExcluded(username: string, patterns: string[]): boolean {
  return patterns.some((pattern) => minimatch(username, pattern, { nocase: true, nonegate: true, nocomment: true }));
}

function creditFor(
  entry: ChangelogEntry,
  cache: ReadonlyMap<number, PRContext | null>,
  exclude: string[],
): { username: string; association?: string } | undefined {
  const number = ownPrNumber(entry);
  const pr = number === undefined ? undefined : cache.get(number);
  const username = pr?.author?.login;
  if (
    !username ||
    pr?.author?.type === 'Bot' ||
    username.toLowerCase().endsWith('[bot]') ||
    isExcluded(username, exclude)
  ) {
    return undefined;
  }
  return { username, association: pr.authorAssociation };
}

export function releaseEntries(context: TemplateContext): ChangelogEntry[] {
  return [
    ...context.entries,
    ...(context.sharedEntries ?? []),
    ...(context.bundled ?? []).flatMap((pkg) => [...pkg.entries, ...(pkg.linkedEntries ?? [])]),
  ];
}

export function withContributors(
  context: TemplateContext,
  cache: ReadonlyMap<number, PRContext | null>,
  config: ContributorsConfig,
): TemplateContext {
  const exclude = config.exclude ?? [];
  const thanks = config.thanks === false ? undefined : (config.thanks?.text ?? DEFAULT_THANKS_TEXT);

  const credit = (entry: ChangelogEntry): ChangelogEntry => {
    const contributor = creditFor(entry, cache, exclude);
    if (!contributor) {
      return entry;
    }
    const author = `@${contributor.username}`;
    const isMaintainer = MAINTAINER_ASSOCIATIONS.has(contributor.association ?? '');
    return {
      ...entry,
      author,
      ...(thanks !== undefined && !isMaintainer
        ? // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional template-placeholder syntax
          { descriptionSuffix: thanks.replaceAll('${author}', author) }
        : {}),
    };
  };

  const entries = context.entries.map(credit);
  const sharedEntries = context.sharedEntries?.map(credit);
  const bundled = context.bundled?.map((pkg) => ({
    ...pkg,
    entries: pkg.entries.map(credit),
    ...(pkg.linkedEntries ? { linkedEntries: pkg.linkedEntries.map(credit) } : {}),
  }));
  const credited = {
    ...context,
    entries,
    ...(sharedEntries ? { sharedEntries } : {}),
    ...(bundled ? { bundled } : {}),
  };
  const contributors: string[] = [];
  const seen = new Set<string>();
  for (const entry of releaseEntries(credited)) {
    if (entry.author && !seen.has(entry.author.toLowerCase())) {
      seen.add(entry.author.toLowerCase());
      contributors.push(entry.author);
    }
  }

  return { ...credited, contributors };
}
