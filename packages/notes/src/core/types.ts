import type { MonorepoConfig } from '@releasekit/config';
import type {
  BundledPackage,
  ChangelogRefsMode,
  PackageReleaseSettings,
  VersionBundledPackage,
  VersionBundledRelease,
} from '@releasekit/core';
import type { RetryOptions } from '../utils/retry.js';

export type { RetryOptions };

export type ChangelogType = 'added' | 'changed' | 'deprecated' | 'removed' | 'fixed' | 'security';

export interface PRContext {
  number: number;
  title: string;
  body: string;
  author?: {
    login?: string;
    type?: string;
  };
  authorAssociation?: string;
}

export interface ChangelogEntry {
  id?: string;
  type: ChangelogType;
  description: string;
  issueIds?: string[];
  /** The PR this entry shipped through (trailing `(#N)` of a squash-merge subject); marks which of
   *  {@link issueIds} is the PR vs. a closed issue. */
  prNumber?: string;
  /** In place of {@link prNumber}, on an entry that combines several. */
  prNumbers?: string[];
  scope?: string;
  packageScope?: string;
  primaries?: string[];
  originalType?: string;
  breaking?: boolean;
  leadIn?: string;
  /** Set before the LLM tasks run, because categorizing replaces the scope: this entry updates a dependency. */
  dependency?: boolean;
  /** On a project-wide entry: its commit touched a `sharedPackages` package, so every package's notes list it. */
  sharedPackage?: boolean;
  /** The credited PR author's @username in release notes and their templates. */
  author?: string;
  /** Trusted Markdown rendered after the description and before refs; never set on changelog entries. */
  descriptionSuffix?: string;
  /** Populated upstream of LLM tasks; never serialised to disk. */
  context?: { prs: PRContext[] };
}

export interface PackageChangelog {
  packageName: string;
  version: string;
  previousVersion: string | null;
  tag?: string;
  revisionRange: string;
  repoUrl: string | null;
  date: string;
  entries: ChangelogEntry[];
  sharedPackageEntries?: ChangelogEntry[];
  bundled?: VersionBundledPackage[];
}

export type BundledRelease = Omit<VersionBundledRelease, 'entries'> & { entries: ChangelogEntry[] };

export type InputSource = 'version';

export interface ChangelogInput {
  source: InputSource;
  packages: PackageChangelog[];
  /** Project-wide entries, from commits that touch no package outside `sharedPackages`. */
  sharedEntries?: ChangelogEntry[];
  bundledReleases?: BundledRelease[];
  metadata?: {
    repoUrl?: string;
    defaultBranch?: string;
  };
}

export interface EnhancedCategory {
  name: string;
  entries: ChangelogEntry[];
}

export interface EnhancedData {
  summary?: string;
  categories?: EnhancedCategory[];
  releaseNotes?: string;
}

export interface TemplateContext {
  packageName: string;
  version: string;
  previousVersion: string | null;
  date: string;
  repoUrl: string | null;
  entries: ChangelogEntry[];
  compareUrl?: string;
  enhanced?: EnhancedData;
  isFirstRelease?: boolean;
  /** Shared-package entries, listed after the version's own. */
  sharedEntries?: ChangelogEntry[];
  /** A primary's bundled packages. Release notes only: the changelog never lists them. */
  bundled?: BundledPackage<ChangelogEntry>[];
  /** Credited authors' @usernames, in order of first appearance. Release notes only. */
  contributors?: string[];
}

export interface TemplateEntry extends ChangelogEntry {
  /** The built-in renderer's line: refs rendered, mentions and comment openers escaped. */
  line: string;
}

export interface TemplateSection {
  label: string;
  entries: TemplateEntry[];
}

/** What a template sees for one version. */
export interface TemplateBundledPackage extends Omit<BundledPackage<ChangelogEntry>, 'entries' | 'linkedEntries'> {
  /** Only its breaking changes when `releases` is set. */
  sections: TemplateSection[];
}

export interface TemplateVersion extends Omit<TemplateContext, 'entries' | 'enhanced' | 'sharedEntries' | 'bundled'> {
  entries: TemplateEntry[];
  /** LLM categories when `categorize` ran, otherwise commit-type groups. Breaking leads unless `categoryOrder` places it. */
  sections: TemplateSection[];
  /** Shared-package entries in commit-type groups. Empty in a root changelog. */
  shared: TemplateSection[];
  /** A primary's bundled packages, each in commit-type groups. Empty outside release notes. */
  bundled: TemplateBundledPackage[];
  enhanced?: Omit<EnhancedData, 'categories'>;
}

export interface DocumentContext {
  project: {
    name: string;
    repoUrl?: string;
  };
  versions: TemplateVersion[];
  unreleased?: TemplateVersion;
  compareUrls?: Record<string, string>;
  /** A root changelog's project-wide entries for the run, in commit-type groups. Empty otherwise. */
  shared: TemplateSection[];
  /** Templates can use this to suppress document-level headings that are redundant
   *  when the content is embedded in a release that already shows the package/version. */
  perPackage?: boolean;
  /** `'release'` is the GitHub release body. Templates can branch on it - e.g. emit docs-site
   *  YAML frontmatter only for `'file'`, since it would render as literal text in a GitHub release. */
  output?: 'file' | 'release';
}

export interface LLMOptions {
  timeout?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface LLMPromptOverrides {
  enhance?: string;
  categorize?: string;
  enhanceAndCategorize?: string;
  summarize?: string;
  releaseNotes?: string;
}

export interface LLMPromptsConfig {
  instructions?: LLMPromptOverrides;
}

export interface LLMCategory {
  name: string;
  description: string;
  scopes?: string[];
}

export interface ScopeRules {
  allowed?: string[];
  caseSensitive?: boolean;
  invalidScopeAction?: 'remove' | 'keep' | 'fallback';
  fallbackScope?: string;
}

export interface ScopeConfig {
  mode?: 'restricted' | 'packages' | 'none' | 'unrestricted';
  rules?: ScopeRules;
}

export interface Config {
  changelog?: false | ChangelogConfig;
  releaseNotes?: false | ReleaseNotesConfig;
  /** The release's `publish.githubRelease`, absent when its GitHub releases can't be linked for a package's notes. */
  githubRelease?: PackageReleaseSettings;
  monorepo?: MonorepoConfig;
}

export type JSONSchema = Record<string, unknown>;

export interface CompleteOptions {
  maxTokens?: number;
  temperature?: number;
  timeout?: number;
  schema?: JSONSchema;
  toolName?: string;
}

export type TemplateEngine = 'handlebars' | 'liquid' | 'ejs';

export interface TemplateConfig {
  path?: string;
  engine?: TemplateEngine;
}

export interface LLMConfig {
  provider: 'openai' | 'openai-compatible' | 'anthropic' | 'ollama';
  model?: string;
  baseURL?: string;
  apiKey?: string;
  options?: {
    timeout?: number;
    maxTokens?: number;
    temperature?: number;
  };
  concurrency?: number;
  retry?: RetryOptions;
  tasks?: {
    summarize?: boolean;
    enhance?: boolean;
    categorize?: boolean;
    releaseNotes?: boolean;
  };
  context?: {
    pullRequests?: boolean;
  };
  examples?: number;
  categoryOrder?: string[];
  cache?: boolean;
  /** Merge each category's dependency updates into one entry. Default true. */
  combineDependencies?: boolean;
  categories?: LLMCategory[];
  style?: string;
  scopes?: ScopeConfig;
  prompts?: {
    instructions?: Record<string, string>;
  };
}

export type LocationMode = 'root' | 'packages' | 'both';

export interface ChangelogConfig {
  mode?: LocationMode;
  file?: string;
  templates?: TemplateConfig;
  refs?: ChangelogRefsMode;
}

export interface LinksConfig {
  items?: Array<{ label: string; url: string }>;
  fromPRBodyMarker?: string;
  title?: string;
}

export interface ReleaseNotesFileConfig {
  dir?: string;
}

export interface FirstReleaseConfig {
  /** Supports ${packageName} and ${version}. */
  text?: string;
}

export interface ContributorsConfig {
  thanks?: false | { text?: string };
  list?: false | { title?: string };
  exclude?: string[];
}

export interface ReleaseNotesConfig {
  file?: ReleaseNotesFileConfig;
  templates?: TemplateConfig;
  llm?: LLMConfig;
  links?: LinksConfig;
  firstRelease?: false | FirstReleaseConfig;
  contributors?: ContributorsConfig;
}
