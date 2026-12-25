import { type PublishConfig as BasePublishConfig, PublishConfigSchema } from '@releasekit/config';
import type { ChangelogRefsMode, VersionOutput } from '@releasekit/core';
import type { ReleaseRepo } from './release-repo.js';
import type { PackageManager } from './utils/package-manager.js';
import type { RateLimitBudget } from './utils/publish-retry.js';

export interface NpmConfig {
  enabled: boolean;
  auth: 'auto' | 'oidc' | 'token';
  provenance: boolean;
  access: 'public' | 'restricted';
  registry: string;
  copyFiles: string[];
  tag: string;
  publishOrder: string[];
}

export interface CargoConfig {
  enabled: boolean;
  noVerify: boolean;
  publishOrder: string[];
  clean: boolean;
}

export interface PubConfig {
  enabled: boolean;
  publishOrder: string[];
}

export interface GitConfig {
  push: boolean;
  pushMethod: 'auto' | 'ssh' | 'https';
  remote: string;
  branch: string | undefined;
  httpsTokenEnv?: string;
  skipHooks?: boolean;
  formatCommand?: string;
}

export interface GitHubReleaseConfig {
  enabled: boolean;
  draft: boolean;
  perPackage: boolean;
  prerelease: 'auto' | boolean;
  body: 'auto' | 'releaseNotes' | 'changelog' | 'generated' | 'none';
  titleTemplate: string;
  skipPackages: string[];
}

export interface VerifyRegistryConfig {
  enabled: boolean;
  maxAttempts: number;
  initialDelay: number;
  backoffMultiplier: number;
}

export interface VerifyConfig {
  npm: VerifyRegistryConfig;
  cargo: VerifyRegistryConfig;
  pub: VerifyRegistryConfig;
}

export interface PublishConfig {
  npm: NpmConfig;
  cargo: CargoConfig;
  pub: PubConfig;
  git: GitConfig;
  githubRelease: GitHubReleaseConfig;
  maxRateLimitWait: number;
  verify: VerifyConfig;
  /** `notes.changelog.refs`, for release bodies built from changelog entries. */
  changelogRefs: ChangelogRefsMode;
  /** `version.tagTemplate`, for finding the package a tag names. */
  tagTemplate?: string;
}

export interface PublishCliOptions {
  input?: string;
  config?: string;
  registry: 'npm' | 'cargo' | 'pub' | 'all';
  npmAuth: 'auto' | 'oidc' | 'token';
  dryRun: boolean;
  skipGit: boolean;
  skipGitCommit?: boolean;
  skipPublish: boolean;
  skipGithubRelease: boolean;
  skipVerification: boolean;
  json: boolean;
  verbose: boolean;
  releaseNotes?: Record<string, string>;
  additionalFiles?: string[];
}

export interface PublishResult {
  packageName: string;
  /** The name in `VersionOutput`. Some crates and Dart packages have a different registry `packageName`. */
  updatePackageName: string;
  version: string;
  registry: 'npm' | 'cargo' | 'pub';
  success: boolean;
  skipped: boolean;
  reason?: string;
  alreadyPublished?: boolean;
  /** Absent for packages that were never attempted (e.g. private or already-published skips). */
  attempts?: number;
}

export interface VerificationResult {
  packageName: string;
  version: string;
  registry: 'npm' | 'cargo' | 'pub';
  verified: boolean;
  attempts: number;
}

export interface GitHubReleaseResult {
  tag: string;
  url?: string;
  draft: boolean;
  prerelease: boolean;
  success: boolean;
  reason?: string;
}

export interface GitResult {
  committed: boolean;
  tags: string[];
  pushed: boolean;
  /**
   * Set once the release branch push succeeds, dry runs included, even if a tag push after it fails. Unset when only
   * tags are pushed, as in standing-PR mode.
   */
  branch?: string;
  remote?: string;
  /** The release commit this run tagged. Unset in dry runs, and when the caller made the tags (standing-PR mode). */
  commitSha?: string;
}

export interface PublishOutput {
  dryRun: boolean;
  git: GitResult;
  npm: PublishResult[];
  cargo: PublishResult[];
  pub: PublishResult[];
  verification: VerificationResult[];
  githubReleases: GitHubReleaseResult[];
  publishSucceeded: boolean;
}

export interface PipelineContext {
  input: VersionOutput;
  releaseUpdates?: VersionOutput['updates'];
  config: PublishConfig;
  cliOptions: PublishCliOptions;
  packageManager: PackageManager;
  output: PublishOutput;
  cwd: string;
  /** Per-package release notes keyed by package name, passed from the notes pipeline. */
  releaseNotes?: Record<string, string>;
  /** Additional files to stage in the git commit (e.g., changelog files from the notes step). */
  additionalFiles?: string[];
  /** HEAD was already the release commit: nothing was committed this run, but the branch still needs pushing. */
  releaseCommitReused?: boolean;
  /** Shared by every package of a run. */
  rateLimitBudget?: RateLimitBudget;
  /** Read through {@link releaseRepoOf}. */
  repo?: ReleaseRepo;
}

export function getDefaultConfig(): PublishConfig {
  return toPublishConfig(PublishConfigSchema.parse({}));
}

export function toPublishConfig(
  config: BasePublishConfig,
  { changelogRefs = 'link', tagTemplate }: { changelogRefs?: ChangelogRefsMode; tagTemplate?: string } = {},
): PublishConfig {
  // Zod shallow-clones defaults, so nested default objects would otherwise be shared between configs.
  const { npm, cargo, pub, git, githubRelease, maxRateLimitWait, verify } = structuredClone(config);
  return {
    npm,
    cargo,
    pub,
    // publish.git has no schema defaults (it inherits the top-level git at load), so its fallbacks live here.
    git: {
      push: git?.push ?? true,
      pushMethod: git?.pushMethod ?? 'auto',
      remote: git?.remote ?? 'origin',
      branch: git?.branch,
      httpsTokenEnv: git?.httpsTokenEnv,
      skipHooks: git?.skipHooks ?? false,
      formatCommand: git?.formatCommand,
    },
    githubRelease,
    maxRateLimitWait,
    verify,
    changelogRefs,
    tagTemplate,
  };
}
