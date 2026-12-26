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
  prNumber?: string | readonly string[],
): string {
  if (mode === 'strip') {
    return '';
  }
  const ids = issueIds ?? [];
  const numberOf = (ref: string) => Number(ref.replace(/^#/, ''));
  const prs = [prNumber ?? []].flat().filter((pr) => pr !== '');
  // A PR is normally already in issueIds; fold it in defensively so no path can silently drop it.
  const allIds = [...prs.filter((pr) => !ids.some((id) => numberOf(id) === numberOf(pr))), ...ids];
  if (allIds.length === 0) {
    return '';
  }

  const ownerRepo = mode === 'link' && repoUrl ? parseGitHubOwnerRepo(repoUrl) : null;

  if (ownerRepo && prs.length > 0) {
    const { owner, repo } = ownerRepo;
    // `PR #503`, not a bare `#503`: GitHub expands a bare PR link into an inline card that duplicates the entry.
    const prPart = `${prs.length > 1 ? 'PRs' : 'PR'} ${prs
      .map((raw) => raw.replace(/^#/, ''))
      .map((pr) => `[#${pr}](https://github.com/${owner}/${repo}/pull/${pr})`)
      .join(', ')}`;
    const closes = allIds
      .map((raw) => raw.replace(/^#/, ''))
      .filter((num) => !prs.some((pr) => numberOf(pr) === Number(num)));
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

// A mention is a word-boundary `@name` or `@org/team`, which scoped package names also match. The lookbehind skips
// emails, mid-word `@` and an already-escaped `\@`. Inline-code spans are matched first and left alone, since GitHub
// doesn't linkify a mention inside code. Only single-backtick spans: the variable-length ```(`+)…\1``` form
// backtracks polynomially on adversarial backtick runs (ReDoS), and a mention in a rare multi-backtick span just gets
// a harmless backslash.
const CODE_SPAN_OR_MENTION = /`[^`]*`|(?<![0-9A-Za-z_@\\/])@[A-Za-z0-9][A-Za-z0-9-]*(?:\/[A-Za-z0-9._-]+)?/g;

/** Unescaped, GitHub turns these into mentions that ping or subscribe a real user, org or team. */
export function escapeChangelogMentions(text: string): string {
  return text.replace(CODE_SPAN_OR_MENTION, (match) => (match.startsWith('`') ? match : `\\${match}`));
}

// A mention takes in a package's version, dist-tag or `/*`. A lone backtick would pair with one added around it, and
// backticks added inside a URL would become part of it.
const CODE_SPAN_URL_LONE_BACKTICK_OR_MENTION =
  /\\[\\`]|(?<!`)``(?!`)(?:[^`]|`(?!`))+``(?!`)|`[^`]*`|https?:\/\/[^\s()<>`]+|(`)|(?<![0-9A-Za-z_@\\/])\\?(@[A-Za-z0-9][A-Za-z0-9-]*(?:\/(?:\*|[A-Za-z0-9._-]*[A-Za-z0-9-]))?(?:@[0-9A-Za-z_.+^~-]*[0-9A-Za-z])?)/g;

/** Code, not a backslash: GitHub lists an escaped `\@name` as a contributor to the release. */
function codeChangelogMentions(line: string): string {
  return line.replace(CODE_SPAN_URL_LONE_BACKTICK_OR_MENTION, (match, lone?: string, mention?: string) => {
    if (mention) {
      return `\`${mention}\``;
    }
    return lone ? '\\`' : match;
  });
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
  /** In place of `prNumber`, on an entry that combines several. */
  prNumbers?: string[];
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
    [...(entry.issueIds ?? []), ...(entry.prNumbers ?? [entry.prNumber])],
    mode,
    repoUrl,
  );
  const label = entry.leadIn || entry.scope;
  const refs = renderIssueRefs(entry.issueIds ?? [], mode, repoUrl, entry.prNumbers ?? entry.prNumber);
  const descriptionLine = `- ${label ? `**${label}**: ` : ''}${description}`;
  const ending = `${refs ? ` ${refs}` : ''}${suffix}`;
  const credited = entry.descriptionSuffix;
  // The trusted suffix is held out of mention escaping so a backtick can still pair across it, and it follows the
  // description's words rather than its closing full stop.
  const line = credited
    ? `${descriptionLine.replaceAll(SUFFIX_SLOT, '').replace(/(?<!\.)\.$/, '')}${SUFFIX_SLOT}${ending.replaceAll(SUFFIX_SLOT, '')}`
    : `${descriptionLine}${ending}`;
  const escaped = codeChangelogMentions(line);
  // Last, over the whole line with the suffix in: a backtick in the label can pair with one in the description, and
  // removing a ref or a suffix edge can join the halves of a split opener.
  return escapeCommentOpeners(credited ? escaped.replace(SUFFIX_SLOT, () => credited) : escaped);
}
