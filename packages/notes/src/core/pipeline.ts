import * as path from 'node:path';
import { assertLlmModel, configuredRefsMode, runsLlmTasks } from '@releasekit/config';
import {
  BREAKING_SECTION,
  type BundledPackage,
  debug,
  groupChangelogSections,
  info,
  parseGitHubOwnerRepo,
  renderBundledBlocks,
  renderChangelogEntryLine,
  resolvePackageNotes,
  underPackageHeading,
  unlistedEntries,
  warn,
} from '@releasekit/core';
import { parseVersionOutput } from '../input/version-output.js';
import { withContentHashCache } from '../llm/cache.js';
import { fetchPullRequestContext, resolveGitHubToken } from '../llm/context/prFetcher.js';
import { LLM_DEFAULTS } from '../llm/defaults.js';
import { fetchExamples } from '../llm/examples/fetcher.js';
import type { Example, LLMProvider } from '../llm/index.js';
import { createProvider } from '../llm/index.js';
import { isRetryableLLMError } from '../llm/retryable.js';
import { categorizeEntries } from '../llm/tasks/categorize.js';
import { combineDependencyEntries, markDependencyEntry } from '../llm/tasks/combine.js';
import { enhanceEntries } from '../llm/tasks/enhance.js';
import { enhanceAndCategorize } from '../llm/tasks/enhance-and-categorize.js';
import { generateReleaseNotes } from '../llm/tasks/release-notes.js';
import { summarizeEntries } from '../llm/tasks/summarize.js';
import {
  contributorsBlock,
  type FormatVersionOptions,
  formatVersion,
  linksBlock,
  renderMarkdown,
  sharedPackageBlock,
  versionSections,
  writeChangelog,
} from '../output/markdown.js';
import { nestsReleaseNotes, writeVersionedNotes } from '../output/versioned.js';
import { renderTemplate } from '../templates/loader.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { withRetry } from '../utils/retry.js';
import { ownPrNumber, releaseEntries, withContributors } from './contributors.js';
import type {
  ChangelogEntry,
  ChangelogInput,
  Config,
  DocumentContext,
  EnhancedCategory,
  EnhancedData,
  LLMCategory,
  LLMConfig,
  PackageChangelog,
  PRContext,
  ReleaseNotesConfig,
  TemplateContext,
  TemplateEngine,
  TemplateEntry,
  TemplateSection,
  TemplateVersion,
} from './types.js';

/**
 * For dash-format compound tags (e.g. "scope-pkg-1.2.3" or "scope-pkg-1.2.3-next.1"),
 * find the index of the '-' that separates the package prefix from the semver version.
 */
function findCompoundTagSepPos(tag: string): number {
  let pos = tag.lastIndexOf('-');
  while (pos > 0) {
    const afterDash = pos + 1;
    if (tag.charCodeAt(afterDash) >= 48 && tag.charCodeAt(afterDash) <= 57) {
      let dots = 0;
      for (let i = afterDash; i < tag.length; i++) {
        if (tag[i] === '.') {
          dots++;
        }
      }
      if (dots >= 2) {
        return pos;
      }
    }
    pos = tag.lastIndexOf('-', pos - 1);
  }
  return -1;
}

function isVersionStartAt(tag: string, i: number): boolean {
  const c = tag.charCodeAt(i);
  if (c >= 48 && c <= 57) {
    return true;
  }
  if (tag[i] === 'v') {
    const n = tag.charCodeAt(i + 1);
    return n >= 48 && n <= 57;
  }
  return false;
}

function generateCompareUrl(repoUrl: string, from: string, to: string, packageName?: string, tag?: string): string {
  const isPackageSpecific = from.includes('@') && packageName && from.includes(packageName);

  let toVersion: string;

  if (tag) {
    toVersion = tag;
  } else if (isPackageSpecific) {
    // to: 0.2.0-next.10 -> @releasekit/version@v0.2.0-next.10
    toVersion = `${packageName}@${to.startsWith('v') ? '' : 'v'}${to}`;
  } else {
    // Index-based string operations instead of regex to avoid ReDoS on inputs with many repeated digits.
    const toClean = to.replace(/^v/, '');
    const atPos = from.lastIndexOf('@');
    const dashVPos = from.lastIndexOf('-v');
    if (atPos > 0 && isVersionStartAt(from, atPos + 1)) {
      // Sanitized package-specific tag: "<de-scoped-name>@[v]<version>" (e.g. "scope-pkg@v1.2.3").
      // tagTemplate's ${packageName} strips the "@scope/", so the isPackageSpecific check above can't match it.
      toVersion = `${from.slice(0, atPos + 1)}${from[atPos + 1] === 'v' ? 'v' : ''}${toClean}`;
    } else if (dashVPos > 0 && from.charCodeAt(dashVPos + 2) >= 48 && from.charCodeAt(dashVPos + 2) <= 57) {
      // Compound tag with "v" prefix (e.g. "scope-pkg-v1.2.3")
      toVersion = `${from.slice(0, dashVPos + 1)}v${toClean}`;
    } else {
      const sepPos = findCompoundTagSepPos(from);
      if (sepPos > 0) {
        toVersion = `${from.slice(0, sepPos + 1)}${toClean}`;
      } else {
        // Plain version tag (e.g. "v1.2.3" or "1.2.3")
        toVersion = `${from.startsWith('v') ? 'v' : ''}${toClean}`;
      }
    }
  }

  if (/gitlab\.com/i.test(repoUrl)) {
    return `${repoUrl}/-/compare/${from}...${toVersion}`;
  }
  if (/bitbucket\.org/i.test(repoUrl)) {
    return `${repoUrl}/branches/compare/${from}..${toVersion}`;
  }
  // GitHub and generic git hosts
  return `${repoUrl}/compare/${from}...${toVersion}`;
}

export type RawCategory = { category: string; entries: import('./types.js').ChangelogEntry[] };

export function buildOrderedCategories(
  rawCategories: RawCategory[],
  configCategories?: LLMCategory[],
): EnhancedCategory[] {
  const order = configCategories?.map((c) => c.name) ?? [];
  const mapped = rawCategories.map((c) => ({ name: c.category, entries: c.entries }));
  if (order.length === 0) {
    return mapped;
  }
  return mapped.sort((a, b) => {
    const ai = order.indexOf(a.name);
    const bi = order.indexOf(b.name);
    return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
  });
}

export function createTemplateContext(pkg: PackageChangelog): TemplateContext {
  const compareUrl =
    pkg.repoUrl && pkg.previousVersion
      ? generateCompareUrl(pkg.repoUrl, pkg.previousVersion, pkg.version, pkg.packageName, pkg.tag)
      : undefined;

  return {
    packageName: pkg.packageName,
    version: pkg.version,
    previousVersion: pkg.previousVersion,
    date: pkg.date,
    repoUrl: pkg.repoUrl,
    entries: pkg.entries,
    compareUrl,
    isFirstRelease: pkg.previousVersion === null,
  };
}

function toTemplateVersion(ctx: TemplateContext, options: FormatVersionOptions): TemplateVersion {
  const refs = options.refs ?? 'link';
  const withLine = ({ dependency: _, ...entry }: ChangelogEntry): TemplateEntry => ({
    ...entry,
    line: renderChangelogEntryLine(entry, refs, ctx.repoUrl),
  });

  const toTemplateSection = (s: { label: string; items: ChangelogEntry[] }): TemplateSection => ({
    label: s.label,
    entries: s.items.map(withLine),
  });

  const { enhanced, sharedEntries, bundled, ...rest } = ctx;
  const { categories: _, ...prose } = enhanced ?? {};
  return {
    ...rest,
    entries: ctx.entries.map(withLine),
    sections: versionSections(ctx, options.categoryOrder).map(toTemplateSection),
    shared: groupChangelogSections(sharedEntries ?? [], (e) => e).map(toTemplateSection),
    bundled: (bundled ?? []).map(({ entries, linkedEntries: _linked, ...pkg }) => ({
      ...pkg,
      sections: groupChangelogSections(entries.map(underPackageHeading), (e) => e).map(toTemplateSection),
    })),
    // Set even when absent: EJS throws on a bare `enhanced` that isn't a key.
    enhanced: prose.summary || prose.releaseNotes ? prose : undefined,
  };
}

export function createDocumentContext(
  contexts: TemplateContext[],
  repoUrl: string | undefined,
  options: FormatVersionOptions,
  sharedEntries: ChangelogEntry[] = [],
): DocumentContext {
  const refs = options.refs ?? 'link';
  const compareUrls: Record<string, string> = {};
  for (const ctx of contexts) {
    if (ctx.compareUrl) {
      compareUrls[ctx.version] = ctx.compareUrl;
    }
  }

  return {
    project: {
      name: contexts[0]?.packageName ?? 'project',
      repoUrl,
    },
    versions: contexts.map((ctx) => toTemplateVersion(ctx, options)),
    compareUrls: Object.keys(compareUrls).length > 0 ? compareUrls : undefined,
    shared: groupChangelogSections(sharedEntries, (e) => e).map((s) => ({
      label: s.label,
      entries: s.items.map((entry) => ({
        ...entry,
        line: renderChangelogEntryLine(entry, refs, repoUrl ?? null),
      })),
    })),
  };
}

function createLlmProvider(llmConfig: LLMConfig & { model: string }): LLMProvider {
  const rawProvider = createProvider(llmConfig);
  // Innermost, so a cache hit skips both the provider call and the retry wrapper.
  const baseProvider = llmConfig.cache
    ? withContentHashCache(rawProvider, { model: llmConfig.model, baseURL: llmConfig.baseURL })
    : rawProvider;
  const retryOpts = llmConfig.retry ?? LLM_DEFAULTS.retry;
  const configOptions = llmConfig.options;
  return {
    name: baseProvider.name,
    capabilities: baseProvider.capabilities,
    complete: (messages, opts) =>
      withRetry(() => baseProvider.complete(messages, { ...configOptions, ...opts }), {
        ...retryOpts,
        shouldRetry: isRetryableLLMError,
      }),
  };
}

/** Once per entry, however many primaries bundle its package. */
async function enhanceBundledEntries(
  entries: readonly ChangelogEntry[],
  llmConfig: LLMConfig & { model: string },
  withContext: (entry: ChangelogEntry) => ChangelogEntry,
): Promise<Map<ChangelogEntry, ChangelogEntry>> {
  const raw = [...new Set(entries)];
  if (raw.length === 0) {
    return new Map();
  }
  try {
    info(`Enhancing ${raw.length} bundled entries with LLM...`);
    const enhanced = await enhanceEntries(
      createLlmProvider(llmConfig),
      raw.map(withContext),
      { style: llmConfig.style, prompts: llmConfig.prompts },
      llmConfig.concurrency,
    );
    return new Map(raw.map((entry, i) => [entry, enhanced[i] ?? entry]));
  } catch (error) {
    warn(`LLM enhance of bundled entries failed: ${error instanceof Error ? error.message : String(error)}.`);
    return new Map();
  }
}

/** Description only: categorize's scope and leadIn don't belong in a section grouped by type. */
function ownWording(
  raw: readonly TemplateContext[],
  processed: readonly TemplateContext[],
): Map<ChangelogEntry, ChangelogEntry> {
  const rawByPackage = new Map(raw.map((ctx) => [ctx.packageName, ctx.entries]));
  const wording = new Map<ChangelogEntry, ChangelogEntry>();
  for (const ctx of processed) {
    rawByPackage.get(ctx.packageName)?.forEach((entry, i) => {
      wording.set(entry, { ...entry, description: ctx.entries[i]?.description ?? entry.description });
    });
  }
  return wording;
}

async function processWithLLM(
  context: TemplateContext,
  llmConfig: LLMConfig & { model: string },
  examples: Example[],
  packageNames: string[],
): Promise<TemplateContext> {
  const tasks = llmConfig.tasks ?? {};
  const llmContext = {
    packageName: context.packageName,
    version: context.version,
    previousVersion: context.previousVersion ?? undefined,
    date: context.date,
    // The commit's breaking flag, not the model, puts an entry under Breaking.
    categories: llmConfig.categories?.filter((c) => c.name !== BREAKING_SECTION),
    style: llmConfig.style,
    scopes: llmConfig.scopes,
    prompts: llmConfig.prompts,
    examples,
    packageNames,
  };

  const combineDependencies = llmConfig.combineDependencies !== false;
  let entries = combineDependencies ? context.entries.map(markDependencyEntry) : context.entries;
  const enhanced: EnhancedData = {};

  let provider: LLMProvider;
  try {
    info(`Using LLM provider: ${llmConfig.provider}${llmConfig.model ? ` (${llmConfig.model})` : ''}`);
    if (llmConfig.baseURL) {
      info(`LLM base URL: ${llmConfig.baseURL}`);
    }

    provider = createLlmProvider(llmConfig);

    const activeTasks = Object.entries(tasks)
      .filter(([, enabled]) => enabled)
      .map(([name]) => name);
    info(`Running LLM tasks: ${activeTasks.join(', ')}`);
  } catch (error) {
    warn(`LLM setup failed: ${error instanceof Error ? error.message : String(error)}`);
    warn('Falling back to non-LLM release notes. Check your LLM config or set RELEASEKIT_DEBUG=1 for details.');
    return context;
  }

  // Each task soft-fails independently: a late summarize/releaseNotes failure must not discard the
  // (already paid-for) enhancement and categorization computed earlier in the same run.
  const taskFailed = (task: string, error: unknown): void => {
    warn(`LLM ${task} failed: ${error instanceof Error ? error.message : String(error)}. Keeping results so far.`);
  };

  if (tasks.enhance && tasks.categorize) {
    try {
      info('Enhancing and categorizing entries with LLM...');
      const result = await enhanceAndCategorize(provider, entries, llmContext);
      entries = result.enhancedEntries;
      enhanced.categories = buildOrderedCategories(result.categories, llmContext.categories);
      info(`Enhanced ${entries.length} entries into ${result.categories.length} categories`);
    } catch (error) {
      taskFailed('enhance+categorize', error);
    }
  } else {
    if (tasks.enhance) {
      try {
        info('Enhancing entries with LLM...');
        entries = await enhanceEntries(provider, entries, llmContext, llmConfig.concurrency);
        info(`Enhanced ${entries.length} entries`);
      } catch (error) {
        taskFailed('enhance', error);
      }
    }

    if (tasks.categorize) {
      try {
        info('Categorizing entries with LLM...');
        const categorized = await categorizeEntries(provider, entries, llmContext);
        enhanced.categories = buildOrderedCategories(categorized, llmContext.categories);
        info(`Created ${categorized.length} categories`);
      } catch (error) {
        taskFailed('categorize', error);
      }
    }
  }

  if (combineDependencies && enhanced.categories) {
    enhanced.categories = await combineDependencyEntries(provider, enhanced.categories, llmConfig.style);
  }

  const hasNotesContent = entries.length > 0 || !(context.bundled?.length || context.sharedEntries?.length);

  if (tasks.summarize && hasNotesContent) {
    try {
      info('Summarizing entries with LLM...');
      enhanced.summary = await summarizeEntries(provider, entries, llmContext);
      if (enhanced.summary) {
        info('Summary generated successfully');
        debug(`Summary: ${enhanced.summary.substring(0, 100)}...`);
      } else {
        warn('Summary generation returned empty result');
      }
    } catch (error) {
      taskFailed('summarize', error);
    }
  }

  if (tasks.releaseNotes && hasNotesContent) {
    try {
      info('Generating release notes with LLM...');
      enhanced.releaseNotes = await generateReleaseNotes(provider, entries, llmContext);
      if (enhanced.releaseNotes) {
        info('Release notes generated successfully');
      } else {
        warn('Release notes generation returned empty result');
      }
    } catch (error) {
      taskFailed('releaseNotes', error);
    }
  }

  return {
    ...context,
    entries,
    enhanced,
  };
}

function withBundled(
  ctx: TemplateContext,
  bundled: BundledPackage<ChangelogEntry>[],
  foldDependencies: boolean,
): TemplateContext {
  if (bundled.length === 0) {
    return ctx;
  }
  // A primary bumped only for its bundled packages: they are its notes, not its placeholder.
  const entries = ctx.entries.filter((e) => e.description !== `Update version to ${ctx.version}`);
  if (!foldDependencies) {
    return { ...ctx, entries, bundled };
  }
  const moves = (e: ChangelogEntry): boolean => !e.breaking && Boolean(markDependencyEntry(e).dependency);
  const kept = bundled
    .map((pkg) => ({ ...pkg, entries: pkg.entries.filter((e) => !moves(e)) }))
    .filter((pkg) => pkg.releases || pkg.entries.length > 0);
  return {
    ...ctx,
    entries: [...entries, ...bundled.flatMap((pkg) => pkg.entries.filter(moves))],
    ...(kept.length > 0 ? { bundled: kept } : {}),
  };
}

function withoutThanks(ctx: TemplateContext): TemplateContext {
  const strip = (entries: ChangelogEntry[]): ChangelogEntry[] =>
    entries.map(({ descriptionSuffix: _thanks, ...entry }) => entry);
  return {
    ...ctx,
    sharedEntries: ctx.sharedEntries && strip(ctx.sharedEntries),
    bundled: ctx.bundled?.map((pkg) => ({ ...pkg, entries: strip(pkg.entries) })),
  };
}

// Never the changelog document - release notes aren't a changelog.
function renderReleaseNotes(
  ctx: TemplateContext,
  output: 'file' | 'release',
  releaseNotesConfig: ReleaseNotesConfig,
  fmtOpts: FormatVersionOptions,
): string {
  if (releaseNotesConfig.templates?.path) {
    const templatePath = path.resolve(releaseNotesConfig.templates.path);
    const docCtx = {
      ...createDocumentContext([ctx], ctx.repoUrl ?? undefined, fmtOpts),
      perPackage: true,
      output,
    };
    return renderTemplate(templatePath, docCtx, releaseNotesConfig.templates.engine as TemplateEngine | undefined)
      .content;
  }
  const refs = fmtOpts.refs ?? 'link';
  const prose = ctx.enhanced?.releaseNotes;
  const contributors = contributorsBlock(ctx, releaseNotesConfig.contributors);
  const contentFmtOpts = contributors ? { ...fmtOpts, links: undefined } : fmtOpts;
  // The prose can't thank anyone inline, so the sections beside it leave thanks to the list too.
  const beside = prose ? withoutThanks(ctx) : ctx;
  const own = prose
    ? [prose.trimEnd(), sharedPackageBlock(beside, refs)]
    : [formatVersion(ctx, contentFmtOpts).trimEnd()];
  const links = contributors && !prose ? linksBlock(ctx, fmtOpts.links) : undefined;
  const blocks = [
    ...own,
    ...renderBundledBlocks(beside.bundled ?? [], 3, refs, ctx.repoUrl),
    contributors,
    links,
  ].filter((block): block is string => !!block);
  return prose && blocks.length === 1 ? prose : `${blocks.join('\n\n')}\n`;
}

export interface PipelineResult {
  /** Per-package rendered markdown keyed by package name. */
  packageNotes: Record<string, string>;
  /** File paths that were written to disk. */
  files: string[];
  /** GitHub release notes content keyed by package name. */
  releaseNotes?: Record<string, string>;
}

export interface PipelineOptions {
  /**
   * Skip the LLM pass and the release-notes file write. Use during standing-PR update so the
   * standing-PR workflow doesn't depend on LLM availability and doesn't pay for
   * an LLM call on every push to main.
   */
  skipReleaseNotes?: boolean;
  /** Use during publish from manifest to regenerate only the release notes against an already-bumped tree. */
  skipChangelogs?: boolean;
  /**
   * Generate release notes only for these packages, and no changelogs. The other packages still count toward the
   * release-notes file layout.
   */
  releaseNotesFor?: string[];
}

export async function runPipeline(
  input: ChangelogInput,
  config: Config,
  dryRun: boolean,
  pipelineOptions?: PipelineOptions,
): Promise<PipelineResult> {
  debug(`Processing ${input.packages.length} package(s)`);

  // The changelog renders from these; LLM output goes only to release surfaces.
  const changelogContexts = input.packages.map(createTemplateContext);
  const releaseNotesFor = pipelineOptions?.releaseNotesFor;
  let releaseNotesContexts = releaseNotesFor
    ? changelogContexts.filter((ctx) => releaseNotesFor.includes(ctx.packageName))
    : changelogContexts;

  const changelogConfig = config.changelog === false ? false : { mode: 'root' as const, ...(config.changelog ?? {}) };
  const releaseNotesConfig =
    config.releaseNotes === false || config.releaseNotes === undefined ? undefined : config.releaseNotes;

  const sharedEntries = input.sharedEntries ?? [];
  const run = { changelogs: input.packages, sharedEntries, bundledReleases: input.bundledReleases };
  const notesByPackage = new Map(
    input.packages.map((pkg) => [pkg.packageName, resolvePackageNotes(run, pkg, config.githubRelease)]),
  );
  let enhancedBundled = new Map<ChangelogEntry, ChangelogEntry>();

  const llmConfig = releaseNotesConfig?.llm;
  const llmTasksEnabled = llmConfig ? runsLlmTasks(llmConfig, pipelineOptions?.skipReleaseNotes) : false;
  if (llmConfig && llmTasksEnabled) {
    assertLlmModel(llmConfig);
    info('Processing with LLM enhancement');
  }

  const withShared = (ctx: TemplateContext): TemplateContext => {
    const projectWide = notesByPackage.get(ctx.packageName)?.projectWide ?? [];
    return projectWide.length > 0 ? { ...ctx, sharedEntries: projectWide } : ctx;
  };
  // Prose replaces the primary's own entries, so an update moved there wouldn't be listed at all.
  const foldDependencies = Boolean(
    llmTasksEnabled &&
      llmConfig?.tasks?.categorize &&
      !llmConfig.tasks.releaseNotes &&
      llmConfig.combineDependencies !== false,
  );
  releaseNotesContexts = releaseNotesContexts
    .map(withShared)
    .map((ctx) => withBundled(ctx, notesByPackage.get(ctx.packageName)?.bundled ?? [], foldDependencies));
  // Later steps copy the entries, and the LLM's wording is keyed by these originals.
  const originalContexts = releaseNotesContexts;

  const contributorsConfig = pipelineOptions?.skipReleaseNotes ? undefined : releaseNotesConfig?.contributors;
  const pullRequestsEnabled = Boolean(llmConfig && llmTasksEnabled && llmConfig.context?.pullRequests !== false);
  // Enhance only: categorize would nest its categories under each bundled package's heading.
  const bundledEntries =
    llmConfig && llmTasksEnabled && llmConfig.tasks?.enhance
      ? originalContexts.flatMap((ctx) => (ctx.bundled ?? []).flatMap((pkg) => pkg.entries))
      : [];
  const prCache = new Map<number, PRContext | null>();
  const repoUrl = releaseNotesContexts[0]?.repoUrl ?? input.metadata?.repoUrl;
  const ownerRepo = repoUrl ? parseGitHubOwnerRepo(repoUrl) : null;
  // Only an entry's own PR describes its change; a PR named by a closing ref is a different change.
  const contextPrNumbers = pullRequestsEnabled
    ? [...releaseNotesContexts.flatMap((ctx) => ctx.entries), ...bundledEntries].flatMap(
        (entry) => ownPrNumber(entry) ?? [],
      )
    : [];
  const contributorPrNumbers = contributorsConfig
    ? releaseNotesContexts.flatMap((ctx) => releaseEntries(ctx).flatMap((entry) => ownPrNumber(entry) ?? []))
    : [];
  const allPrNumbers = [...new Set([...contextPrNumbers, ...contributorPrNumbers])];

  if (contributorsConfig && !ownerRepo && contributorPrNumbers.length > 0) {
    warn('Contributors need a GitHub repository URL — rendering no credits');
  }

  if (ownerRepo && allPrNumbers.length > 0) {
    const token = resolveGitHubToken();
    if (!token) {
      if (pullRequestsEnabled && contributorsConfig) {
        warn('No GitHub token available — skipping PR context and contributor fetch (set GITHUB_TOKEN to enable)');
      } else if (contributorsConfig) {
        warn('No GitHub token available — skipping contributor fetch (set GITHUB_TOKEN to enable)');
      } else {
        warn('No GitHub token available — skipping PR context fetch (set GITHUB_TOKEN to enable)');
      }
    } else {
      debug(`Fetching ${allPrNumbers.length} PR(s)`);
      await fetchPullRequestContext(ownerRepo.owner, ownerRepo.repo, allPrNumbers, token, prCache);
      debug(`Loaded data for ${prCache.size} PR(s)`);
      const unfetched = new Set(contributorPrNumbers.filter((number) => !prCache.has(number)));
      if (unfetched.size > 0) {
        warn(
          `Could not look up ${unfetched.size} PR(s) for contributor credits, so their authors are not credited (set RELEASEKIT_DEBUG=1 for details)`,
        );
      }
    }
  }

  if (contributorsConfig) {
    releaseNotesContexts = releaseNotesContexts.map((ctx) => withContributors(ctx, prCache, contributorsConfig));
  }

  const withPrContext = (entry: ChangelogEntry): ChangelogEntry => {
    const number = ownPrNumber(entry);
    const pr = number === undefined ? undefined : prCache.get(number);
    return pr ? { ...entry, context: { prs: [pr] } } : entry;
  };
  if (pullRequestsEnabled && prCache.size > 0) {
    releaseNotesContexts = releaseNotesContexts.map((ctx) => ({ ...ctx, entries: ctx.entries.map(withPrContext) }));
  }

  if (llmConfig && llmTasksEnabled) {
    // Narrows `model` for this block; the check above already ran before any fetch.
    assertLlmModel(llmConfig);
    const examplesCount = llmConfig.examples ?? 3;
    const examplesByPackage = new Map<string, Example[]>();

    if (examplesCount > 0 && ownerRepo) {
      await Promise.all(
        releaseNotesContexts.map(async (ctx) => {
          const examples = await fetchExamples({
            owner: ownerRepo.owner,
            repo: ownerRepo.repo,
            packageName: ctx.packageName,
            count: examplesCount,
            isMonorepo: input.packages.length > 1,
          });
          examplesByPackage.set(ctx.packageName, examples);
          if (examples.length > 0) {
            debug(`Loaded ${examples.length} example(s) for ${ctx.packageName}`);
          }
        }),
      );
    }

    const allPackageNames = input.packages.map((p) => p.packageName);
    // Bound cross-package fan-out with the same `concurrency` knob used within a package, so a large
    // monorepo doesn't open one in-flight LLM request per package all at once and trip rate limits.
    const concurrency = llmConfig.concurrency ?? LLM_DEFAULTS.concurrency;
    releaseNotesContexts = await mapWithConcurrency(releaseNotesContexts, concurrency, (ctx) =>
      processWithLLM(ctx, llmConfig, examplesByPackage.get(ctx.packageName) ?? [], allPackageNames),
    );

    if (bundledEntries.length > 0) {
      // So a package's own notes and its bundled sections read the same.
      const own = ownWording(originalContexts, releaseNotesContexts);
      const rest = bundledEntries.filter((e) => !own.has(e));
      const enhanced = await enhanceBundledEntries(rest, llmConfig, withPrContext);
      enhancedBundled = new Map([...own, ...enhanced]);
    }
  }

  releaseNotesContexts = releaseNotesContexts.map((ctx, c) => {
    if (!ctx.bundled) {
      return ctx;
    }
    const originals = originalContexts[c]?.bundled;
    const bundled = ctx.bundled.map((pkg, p) => ({
      ...pkg,
      entries: pkg.entries.map((e, i) => {
        const original = originals?.[p]?.entries[i];
        return { ...e, ...(original && enhancedBundled.get(original)) };
      }),
    }));
    return { ...ctx, bundled };
  });

  const files: string[] = [];

  const fmtOpts: FormatVersionOptions = {
    includePackageName: input.packages.length > 1 || changelogContexts.some((c) => c.packageName.includes('/')),
    categoryOrder: llmConfig?.categoryOrder,
    links: releaseNotesConfig?.links,
    firstRelease: releaseNotesConfig?.firstRelease,
    refs: configuredRefsMode(config),
  };

  if (!pipelineOptions?.skipChangelogs && !releaseNotesFor && changelogConfig !== false && changelogConfig.mode) {
    const fileName = changelogConfig.file ?? 'CHANGELOG.md';
    const mode = changelogConfig.mode;
    const templates = changelogConfig.templates;

    const renderChangelog = (
      ctxs: TemplateContext[],
      options: FormatVersionOptions,
      runSharedEntries?: ChangelogEntry[],
    ): string =>
      templates?.path
        ? renderTemplate(
            path.resolve(templates.path),
            createDocumentContext(ctxs, ctxs[0]?.repoUrl ?? undefined, options, runSharedEntries),
            templates.engine,
          ).content
        : renderMarkdown(ctxs, options, runSharedEntries);

    info(`Generating changelog → ${fileName}`);

    try {
      if (mode === 'root' || mode === 'both') {
        const runEntries = changelogContexts.flatMap((ctx) => ctx.entries);
        writeChangelog(
          fileName,
          renderChangelog(changelogContexts, fmtOpts, unlistedEntries(sharedEntries, runEntries)),
          dryRun,
        );
        if (!dryRun) {
          files.push(fileName);
        }
      }

      if (mode === 'packages' || mode === 'both') {
        const refs = fmtOpts.refs;
        const monoFiles = await writeMonorepoFiles(
          changelogContexts.map(withShared).map((ctx) => ({ ...ctx, entries: ctx.entries.map(underPackageHeading) })),
          config,
          dryRun,
          fileName,
          (ctxs) => renderChangelog(ctxs, { refs }),
        );
        files.push(...monoFiles);
      }
    } catch (error) {
      warn(`Failed to write changelog: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!pipelineOptions?.skipReleaseNotes && releaseNotesConfig?.file?.dir) {
    const dir = releaseNotesConfig.file.dir;
    info(`Generating release notes → ${dir}`);

    try {
      const nested = nestsReleaseNotes(input.packages.length);

      const versionedFiles = writeVersionedNotes(releaseNotesContexts, dir, dryRun, nested, (ctx) =>
        renderReleaseNotes(ctx, 'file', releaseNotesConfig, fmtOpts),
      );
      files.push(...versionedFiles);
    } catch (error) {
      warn(`Failed to write release notes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Keyed by package, so it keeps the bare header (no includePackageName).
  const packageNotes = Object.fromEntries(
    changelogContexts.map((ctx) => [
      ctx.packageName,
      formatVersion(withShared(ctx), { firstRelease: releaseNotesConfig?.firstRelease }),
    ]),
  );
  const releaseNotesResult: Record<string, string> = {};
  for (const ctx of releaseNotesContexts) {
    // Under skipReleaseNotes, leave the map empty, or the callsite treats it as available content and propagates it.
    if (pipelineOptions?.skipReleaseNotes || !releaseNotesConfig) {
      continue;
    }
    try {
      releaseNotesResult[ctx.packageName] = renderReleaseNotes(ctx, 'release', releaseNotesConfig, fmtOpts);
    } catch (err) {
      warn(
        `Failed to render release notes for ${ctx.packageName}: ${err instanceof Error ? err.message : String(err)}`,
      );
      warn(`${ctx.packageName}'s GitHub release body uses the githubRelease.body fallback instead`);
    }
  }

  return {
    packageNotes,
    files,
    releaseNotes: Object.keys(releaseNotesResult).length > 0 ? releaseNotesResult : undefined,
  };
}

export async function processInput(
  inputJson: string,
  config: Config,
  dryRun: boolean,
  pipelineOptions?: PipelineOptions,
): Promise<PipelineResult> {
  const input = parseVersionOutput(inputJson);
  return runPipeline(input, config, dryRun, pipelineOptions);
}

async function writeMonorepoFiles(
  contexts: TemplateContext[],
  config: Config,
  dryRun: boolean,
  fileName: string,
  render: (contexts: TemplateContext[]) => string,
): Promise<string[]> {
  const { detectMonorepo, writeMonorepoChangelogs } = await import('../monorepo/aggregator.js');
  const cwd = process.cwd();
  const detected = detectMonorepo(cwd);

  if (!detected.isMonorepo) {
    return [];
  }

  return writeMonorepoChangelogs(
    contexts,
    {
      rootPath: config.monorepo?.rootPath ?? cwd,
      packagesPath: config.monorepo?.packagesPath ?? detected.packagesPath,
      fileName,
    },
    render,
    dryRun,
  );
}
