/* eslint-disable local/no-bare-issue-refs -- the #NNN below are examples of the reference format this module renders, not issue citations */

import { escapeCommentOpeners } from './marker.js';

export type ChangelogRefsMode = 'strip' | 'escape' | 'link';

export function parseGitHubOwnerRepo(repoUrl: string): { owner: string; repo: string } | null {
  const [, scpOwner, scpRepo] = repoUrl.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/) ?? [];
  if (scpOwner && scpRepo) {
    return { owner: scpOwner, repo: scpRepo };
  }

  try {
    const url = new URL(repoUrl);
    if (url.hostname !== 'github.com') {
      return null;
    }
    const parts = url.pathname
      .replace(/^\//, '')
      .replace(/\.git$/, '')
      .split('/');
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return { owner: parts[0], repo: parts[1] };
    }
  } catch {
    // not a parseable URL
  }
  return null;
}

/**
 * Returns the whole group including its parentheses, e.g. `(PR #503 · closes #500)`, for callers to append after a
 * single space, or `''` when there's nothing to render.
 */
export function renderIssueRefs(
  issueIds: string[],
  mode: ChangelogRefsMode,
  repoUrl: string | null,
  prNumber?: string,
): string {
  if (mode === 'strip') {
    return '';
  }
  const ids = issueIds ?? [];
  // prNumber is normally already in issueIds; fold it in defensively so no path can silently drop it.
  const allIds =
    prNumber && !ids.some((id) => Number(id.replace(/^#/, '')) === Number(prNumber.replace(/^#/, '')))
      ? [prNumber, ...ids]
      : ids;
  if (allIds.length === 0) {
    return '';
  }

  const ownerRepo = mode === 'link' && repoUrl ? parseGitHubOwnerRepo(repoUrl) : null;

  if (ownerRepo && prNumber) {
    const { owner, repo } = ownerRepo;
    const pr = prNumber.replace(/^#/, '');
    // `PR #503`, not a bare `#503`: GitHub expands a bare PR link into an inline card that duplicates the entry.
    const prPart = `PR [#${pr}](https://github.com/${owner}/${repo}/pull/${pr})`;
    const closes = allIds.map((raw) => raw.replace(/^#/, '')).filter((num) => Number(num) !== Number(pr));
    if (closes.length === 0) {
      return `(${prPart})`;
    }
    const closesPart = closes.map((num) => `[#${num}](https://github.com/${owner}/${repo}/issues/${num})`).join(', ');
    return `(${prPart} · closes ${closesPart})`;
  }

  const rendered = allIds
    .map((raw) => {
      const num = raw.replace(/^#/, '');
      // `/issues/N` redirects to the PR when N is one, so refs needn't be told apart.
      return ownerRepo
        ? `[#${num}](https://github.com/${ownerRepo.owner}/${ownerRepo.repo}/issues/${num})`
        : `\\#${num}`;
    })
    .join(', ');
  return rendered ? `(${rendered})` : '';
}

// A mention is a word-boundary `@name` or `@org/team`, which scoped package names, with an optional version or dist-tag,
// also match. The lookbehind skips emails and mid-word `@`.
const MENTION =
  /(?<![0-9A-Za-z_@\\/])\\?(@[A-Za-z0-9][A-Za-z0-9-]*(?:\/(?:\*|[A-Za-z0-9._-]*[A-Za-z0-9-]))?(?:@[0-9A-Za-z_.+^~-]*[0-9A-Za-z])?)/;
// GitHub doesn't read a mention inside a URL, and a compare link's tags can hold a package name.
const BACKTICKS_URL_OR_MENTION = new RegExp(`\\\\[\\\\\`]|\`+|https?://[^\\s()<>\`]+|${MENTION.source}`, 'g');

function escapeBlockMentions(block: string): string {
  if (!MENTION.test(block)) {
    return block;
  }
  const runs = new Map<number, number[]>();
  for (const { 0: run, index } of [...block.matchAll(/`+/g)].reverse()) {
    const starts = runs.get(run.length);
    if (starts) {
      starts.push(index);
    } else {
      runs.set(run.length, [index]);
    }
  }
  let codeEnd = 0;
  return block.replace(BACKTICKS_URL_OR_MENTION, (match, mention: string | undefined, offset: number) => {
    if (offset < codeEnd) {
      return match;
    }
    if (mention) {
      return `\`${mention}\``;
    }
    if (!match.startsWith('`')) {
      return match;
    }
    // A code span closes at the next run of as many backticks.
    const closers = runs.get(match.length) ?? [];
    while ((closers.at(-1) ?? Number.POSITIVE_INFINITY) <= offset) {
      closers.pop();
    }
    const close = closers.at(-1);
    if (close === undefined) {
      // Unpaired backticks would pair with the ones added around a later mention.
      return MENTION.test(block.slice(offset)) ? match.replaceAll('`', '\\`') : match;
    }
    codeEnd = close + match.length;
    return match;
  });
}

// The capture keeps the fenced blocks, at the odd indexes.
const FENCED_BLOCK = /^(```[^`\n]*\n[\s\S]*?\n```[ \t]*)$/m;
// A code span can wrap onto the next line, but not into another paragraph, list item or heading.
const BLOCK_BREAK = /\n(?=[ \t]*(?:\r?\n|[-*+] |\d+[.)] |#))/;

/**
 * Written as code, since GitHub otherwise reads these as mentions that ping a real user, org or team. A backslash isn't
 * enough: a release still lists an escaped `\@name` as a contributor.
 */
export function escapeChangelogMentions(text: string): string {
  return text
    .split(FENCED_BLOCK)
    .map((part, i) => (i % 2 ? part : part.split(BLOCK_BREAK).map(escapeBlockMentions).join('\n')))
    .join('');
}

// A parenthesised `(#123)` or a bare `#123` at a word boundary, but not one already escaped (`\#`), a markdown link
// (`[#123]`) or part of a `/`-path. One optional leading space is captured so a removed ref doesn't leave a double
// space (bounded `( ?)`, not `(\s*)`, to avoid polynomial backtracking). Inline-code spans are skipped as in the
// mention regex.
const CODE_SPAN_OR_DESC_REF = /`[^`]*`|( ?)(?:\(#(\d+)\)|(?<![\\[/\w])#(\d+)\b)/g;

/**
 * Description refs come from the squash commit subject, and GitHub would otherwise auto-link them into verbose
 * hovercards. A ref also in `appendedRefs` (the appended `(PR … · closes …)` label) is removed as a duplicate.
 */
export function neutralizeDescriptionRefs(
  text: string,
  appendedRefs: Array<string | undefined>,
  mode: ChangelogRefsMode,
  repoUrl: string | null,
): string {
  const appended = new Set(appendedRefs.filter((r): r is string => !!r).map((r) => Number(r.replace(/^#/, ''))));
  const ownerRepo = mode === 'link' && repoUrl ? parseGitHubOwnerRepo(repoUrl) : null;
  const out = text.replace(
    CODE_SPAN_OR_DESC_REF,
    (match, lead: string | undefined, parenNum?: string, bareNum?: string) => {
      const num = parenNum ?? bareNum;
      if (num === undefined) {
        return match; // inline-code span
      }
      const ws = lead ?? '';
      if (appended.has(Number(num)) || mode === 'strip') {
        return '';
      }
      const inner = ownerRepo
        ? `[#${num}](https://github.com/${ownerRepo.owner}/${ownerRepo.repo}/issues/${num})`
        : `\\#${num}`;
      return parenNum !== undefined ? `${ws}(${inner})` : `${ws}${inner}`;
    },
  );
  // `( ?)` only eats the space before a ref, so one removed from the very start leaves the following space behind.
  return out.trim();
}

/** Removes each ref in `refs` from `text`, leaving any other ref as written. */
export function removeDescriptionRefs(text: string, refs: Array<string | undefined>): string {
  const remove = new Set(refs.filter((r): r is string => !!r).map((r) => Number(r.replace(/^#/, ''))));
  return text
    .replace(CODE_SPAN_OR_DESC_REF, (match, _lead: string | undefined, parenNum?: string, bareNum?: string) => {
      const num = parenNum ?? bareNum;
      return num !== undefined && remove.has(Number(num)) ? '' : match;
    })
    .trim();
}

/** A private-use character that marks where a trusted suffix goes while the rest of the line is escaped. */
const SUFFIX_SLOT = '\uE000';

export interface ChangelogEntryLineInput {
  description: string;
  scope?: string;
  /** An LLM-written label, shown in the scope's place. */
  leadIn?: string;
  issueIds?: string[];
  prNumber?: string;
  /** Trusted Markdown between the description and refs, used for contributor thanks in release notes. */
  descriptionSuffix?: string;
}

/** A breaking entry gets no marker here: every surface lists it under the Breaking section. */
export function renderChangelogEntryLine(
  entry: ChangelogEntryLineInput,
  mode: ChangelogRefsMode,
  repoUrl: string | null,
  suffix = '',
): string {
  const description = neutralizeDescriptionRefs(
    entry.description,
    [...(entry.issueIds ?? []), entry.prNumber],
    mode,
    repoUrl,
  );
  const label = entry.leadIn || entry.scope;
  const refs = renderIssueRefs(entry.issueIds ?? [], mode, repoUrl, entry.prNumber);
  const descriptionLine = `- ${label ? `**${label}**: ` : ''}${description}`;
  const ending = `${refs ? ` ${refs}` : ''}${suffix}`;
  const credited = entry.descriptionSuffix;
  // The trusted suffix is held out of mention escaping so a backtick can still pair across it, and it follows the
  // description's words rather than its closing full stop.
  const line = credited
    ? `${descriptionLine.replaceAll(SUFFIX_SLOT, '').replace(/(?<!\.)\.$/, '')}${SUFFIX_SLOT}${ending.replaceAll(SUFFIX_SLOT, '')}`
    : `${descriptionLine}${ending}`;
  const escaped = escapeChangelogMentions(line);
  // Last, over the whole line with the suffix in: a backtick in the label can pair with one in the description, and
  // removing a ref or a suffix edge can join the halves of a split opener.
  return escapeCommentOpeners(credited ? escaped.replace(SUFFIX_SLOT, () => credited) : escaped);
}
