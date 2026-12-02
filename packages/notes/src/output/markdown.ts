import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ChangelogRefsMode,
  type ChangelogSection,
  groupChangelogSections,
  info,
  PROJECT_WIDE_HEADING,
  renderChangelogBlock,
  renderChangelogEntryLine,
  success,
  warn,
} from '@releasekit/core';
import type { ChangelogEntry, FirstReleaseConfig, LinksConfig, TemplateContext } from '../core/types.js';

// A true statement, so it reads fine even when published unedited (automated modes).
// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional template-placeholder syntax
const DEFAULT_FIRST_RELEASE_TEXT = '_First release of ${packageName}._';

export function firstReleaseLine(context: TemplateContext, config?: FirstReleaseConfig | false): string | undefined {
  if (!context.isFirstRelease || config === false) {
    return undefined;
  }
  const template = config?.text ?? DEFAULT_FIRST_RELEASE_TEXT;
  // biome-ignore lint/suspicious/noTemplateCurlyInString: replacing literal template placeholders
  return template.replaceAll('${packageName}', context.packageName).replaceAll('${version}', context.version);
}

interface LinkItem {
  label: string;
  url: string;
}

function parseMdLink(text: string): { label: string; url: string } | null {
  let search = 0;
  while (search < text.length) {
    const bracketOpen = text.indexOf('[', search);
    if (bracketOpen === -1) {
      return null;
    }
    const bracketClose = text.indexOf(']', bracketOpen + 1);
    if (bracketClose === -1) {
      return null;
    }
    if (text[bracketClose + 1] !== '(') {
      search = bracketClose + 1;
      continue;
    }
    const parenClose = text.indexOf(')', bracketClose + 2);
    if (parenClose === -1) {
      return null;
    }
    const label = text.slice(bracketOpen + 1, bracketClose);
    const url = text.slice(bracketClose + 2, parenClose);
    if (/^https?:\/\//.test(url)) {
      return { label, url };
    }
    search = parenClose + 1;
  }
  return null;
}

function extractLinksFromPRBodies(entries: ChangelogEntry[], marker: string): LinkItem[] {
  const seen = new Set<string>();
  const links: LinkItem[] = [];
  for (const entry of entries) {
    for (const pr of entry.context?.prs ?? []) {
      for (const line of pr.body.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith(marker)) {
          continue;
        }
        const rest = trimmed.slice(marker.length).trim();
        const mdLink = parseMdLink(rest);
        if (mdLink) {
          if (!seen.has(mdLink.url)) {
            seen.add(mdLink.url);
            links.push(mdLink);
          }
        } else {
          const url = /^https?:\/\/\S*/.exec(rest)?.[0];
          if (url && !seen.has(url)) {
            seen.add(url);
            links.push({ label: marker.replace(/:$/, ''), url });
          }
        }
      }
    }
  }
  return links;
}

function resolveLinks(entries: ChangelogEntry[], linksConfig: LinksConfig | undefined): LinkItem[] {
  if (!linksConfig) {
    return [];
  }
  const items = linksConfig.items ?? [];
  const discovered = linksConfig.fromPRBodyMarker
    ? extractLinksFromPRBodies(entries, linksConfig.fromPRBodyMarker)
    : [];
  const seen = new Set(items.map((i) => i.url));
  const merged = [...items];
  for (const link of discovered) {
    if (!seen.has(link.url)) {
      seen.add(link.url);
      merged.push(link);
    }
  }
  return merged;
}

export interface FormatVersionOptions {
  includePackageName?: boolean;
  /** Order to render LLM-categorised sections. */
  categoryOrder?: string[];
  links?: LinksConfig;
  firstRelease?: FirstReleaseConfig | false;
  refs?: ChangelogRefsMode;
}

/** Shared with the template context, so templates group entries as this renderer does. */
export function versionSections(
  context: TemplateContext,
  categoryOrder?: string[],
): ChangelogSection<ChangelogEntry>[] {
  const categories = context.enhanced?.categories;
  return groupChangelogSections(
    context.entries,
    (e) => e,
    categories ? { categories, order: categoryOrder } : undefined,
  );
}

export function sharedPackageBlock(context: TemplateContext, refs: ChangelogRefsMode): string | undefined {
  return context.sharedEntries?.length
    ? renderChangelogBlock(PROJECT_WIDE_HEADING, 3, context.sharedEntries, refs, context.repoUrl)
    : undefined;
}

export function formatVersion(context: TemplateContext, options?: FormatVersionOptions): string {
  const refs = options?.refs ?? 'link';

  const versionLabel =
    options?.includePackageName && context.packageName ? `${context.packageName}@${context.version}` : context.version;
  const versionHeader = context.previousVersion ? `## [${versionLabel}]` : `## ${versionLabel}`;

  const blocks = [`${versionHeader} - ${context.date}`];

  const introLine = firstReleaseLine(context, options?.firstRelease);
  if (introLine) {
    blocks.push(introLine);
  }

  if (context.compareUrl) {
    blocks.push(`[Full Changelog](${context.compareUrl})`);
  }

  if (context.enhanced?.summary) {
    blocks.push(context.enhanced.summary);
  }

  const categories = context.enhanced?.categories;
  for (const section of versionSections(context, options?.categoryOrder)) {
    blocks.push(
      `### ${section.label}`,
      section.items.map((entry) => renderChangelogEntryLine(entry, refs, context.repoUrl)).join('\n'),
    );
  }

  if (categories && categories.length > 0) {
    const links = resolveLinks(context.entries, options?.links);
    if (links.length > 0) {
      blocks.push(
        `### ${options?.links?.title ?? 'Links'}`,
        links.map((link) => `- [${link.label}](${link.url})`).join('\n'),
      );
    }
  }

  const shared = sharedPackageBlock(context, refs);
  if (shared) {
    blocks.push(shared);
  }

  return `${blocks.join('\n\n')}\n`;
}

function formatHeader(): string {
  return `# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
`;
}

/** `sharedEntries` are listed once, after the versions, under a dated heading of their own. */
export function renderMarkdown(
  contexts: TemplateContext[],
  options?: FormatVersionOptions,
  sharedEntries: ChangelogEntry[] = [],
): string {
  const sections: string[] = [formatHeader()];

  for (const context of contexts) {
    sections.push(formatVersion(context, options));
  }

  const first = contexts[0];
  if (first && sharedEntries.length > 0) {
    const heading = `${PROJECT_WIDE_HEADING} - ${first.date}`;
    sections.push(`${renderChangelogBlock(heading, 2, sharedEntries, options?.refs ?? 'link', first.repoUrl)}\n`);
  }

  return sections.join('\n');
}

// semantic-release writes `# [x.y.0]` for minors and majors, standard-version `### [x.y.z]` for patches.
const HEADING_RE = /^#{1,3} (.*)$/gm;
// Link targets don't count: `## [Unreleased](…/compare/v1.2.3...HEAD)` isn't a version heading.
const LINK_TARGET_RE = /\]\([^()[\]]*\)/g;

const VERSION_RE = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;

/** Each heading that names a version, in order, keyed by its text up to the version (a package name, not a date). */
function versionHeadings(markdown: string): Array<{ index: number; level: number; key: string; version: string }> {
  return outsideFences(markdown, HEADING_RE).flatMap((heading) => {
    const text = (heading[1] ?? '').replace(LINK_TARGET_RE, ']').replace(/^\[/, '');
    const version = text.match(VERSION_RE);
    return version
      ? [
          {
            index: heading.index,
            level: heading[0].indexOf(' '),
            // The word naming the version, as `name@1.2.0` or `v1.2.0`: other text, such as a date, can change.
            key: (text.split(/\s+/).find((word) => VERSION_RE.test(word)) ?? version[0]).replace(/[[\]]/g, ''),
            version: version[0],
          },
        ]
      : [];
  });
}

function versionSectionsStart(markdown: string): number {
  return versionHeadings(markdown)[0]?.index ?? -1;
}

const LINK_DEFINITION_LINE_RE = /^\[[^\]\n]+\]: \S/;

/** Where the link definitions that close the file start, or -1 when it doesn't end with any. */
function linkDefinitionsStart(markdown: string): number {
  const lines = markdown.trimEnd().split('\n');
  let first = lines.length;
  while (first > 0 && (LINK_DEFINITION_LINE_RE.test(lines[first - 1] ?? '') || lines[first - 1]?.trim() === '')) {
    first--;
  }
  return first === lines.length ? -1 : lines.slice(0, first).join('\n').length + (first > 0 ? 1 : 0);
}

const FENCE_RE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm;

/** `re`'s matches that aren't inside a fenced code block. */
function outsideFences(markdown: string, re: RegExp): RegExpExecArray[] {
  const fences = [...markdown.matchAll(FENCE_RE)].map((fence) => ({
    from: fence.index,
    to: fence.index + fence[0].length,
  }));
  return [...markdown.matchAll(re)].filter(
    (match) => !fences.some(({ from, to }) => match.index > from && match.index < to),
  );
}

const SECTION_END_RE = /^(#{1,6}) /gm;

/**
 * Drops the sections `keys` name, and the project-wide section after them, as a release whose publish was refused is
 * computed again. A section ends at the next heading of its level or above, a heading naming another version, or the
 * link definitions that close a Keep a Changelog file.
 */
function withoutSections(markdown: string, keys: Set<string>): string {
  const headings = versionHeadings(markdown);
  const versionAt = new Map(headings.map((heading) => [heading.index, heading.version]));
  const definitions = linkDefinitionsStart(markdown);
  const ends = [
    ...outsideFences(markdown, SECTION_END_RE).map((match) => ({ index: match.index, level: match[1]?.length ?? 0 })),
    ...(definitions === -1 ? [] : [{ index: definitions, level: 0 }]),
  ].sort((a, b) => a.index - b.index);
  // A sub-heading naming another version is an older release nested under it, as standard-version writes patches.
  const endOf = (index: number, level: number, version?: string) =>
    ends.find(
      (e) => e.index > index && (e.level <= level || (versionAt.has(e.index) && versionAt.get(e.index) !== version)),
    )?.index ?? markdown.length;
  let result = markdown;
  for (const heading of headings.reverse()) {
    if (keys.has(heading.key)) {
      let end = endOf(heading.index, heading.level, heading.version);
      if (markdown.startsWith(`## ${PROJECT_WIDE_HEADING} - `, end)) {
        end = endOf(end, 2);
      }
      result = result.slice(0, heading.index) + result.slice(end);
    }
  }
  return result;
}

function prependChangelog(existingPath: string, rendered: string, replaceSections: boolean): string {
  const current = fs.existsSync(existingPath) ? fs.readFileSync(existingPath, 'utf-8') : '';
  if (current.trim() === '') {
    return rendered;
  }

  const sectionsStart = versionSectionsStart(rendered);
  if (sectionsStart === -1) {
    warn(
      `Rendered changelog has no version heading (a "#", "##" or "###" heading with a version); nothing added to ${existingPath}`,
    );
    return current;
  }
  const sections = `${rendered.slice(sectionsStart).trimEnd()}\n`;
  const existing = replaceSections
    ? withoutSections(current, new Set(versionHeadings(sections).map((heading) => heading.key)))
    : current;

  const headerEnd =
    versionSectionsStart(existing) === -1 ? linkDefinitionsStart(existing) : versionSectionsStart(existing);
  if (headerEnd === 0) {
    return `${sections}\n${existing}`;
  }
  if (headerEnd === -1) {
    return `${existing.trimEnd()}\n\n${sections}`;
  }
  return `${existing.slice(0, headerEnd).trimEnd()}\n\n${sections}\n${existing.slice(headerEnd)}`;
}

/**
 * `replaceSections` replaces an existing section with the same heading, as when a refused release is computed again.
 * Only where a heading identifies its package: a package's own changelog, or headings that name the package.
 */
export function writeChangelog(outputPath: string, content: string, dryRun: boolean, replaceSections = false): void {
  if (dryRun) {
    info(`[DRY RUN] Changelog preview (would write to ${outputPath}):`);
    info(content);
    return;
  }

  if (outputPath === '-') {
    process.stdout.write(content);
    return;
  }

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(outputPath, prependChangelog(outputPath, content, replaceSections), 'utf-8');
  success(`Changelog written to ${outputPath}`);
}
