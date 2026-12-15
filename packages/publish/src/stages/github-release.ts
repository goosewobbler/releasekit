import type { ChangelogRefsMode, VersionOutput, VersionPackageChangelog, VersionPackageUpdate } from '@releasekit/core';
import {
  assertNotOption,
  debug,
  info,
  isPrerelease,
  matchesPackageName,
  PROJECT_WIDE_HEADING,
  renderBundledBlocks,
  renderChangelogBlock,
  renderChangelogSections,
  resolvePackageNotes,
  sanitizePackageName,
  startsWithVersion,
  success,
  unscopedPackageName,
  warn,
  writeReleaseNotesFile,
} from '@releasekit/core';
import type { GitHubReleaseResult, PipelineContext } from '../types.js';
import { execCommand, execCommandSafe } from '../utils/exec.js';

type BodySource = 'auto' | 'releaseNotes' | 'changelog' | 'generated' | 'none';

interface ReleaseTag {
  tag: string;
  /** The update that carries the tag, when only one does. */
  owner?: VersionPackageUpdate;
  /** A sync release's tag, or one several updates carry. */
  shared: boolean;
  input: VersionOutput;
  /** Whether tagTemplate names packages by `${unscopedPackageName}`. */
  unscopedNames: boolean;
}

function resolveNotes(
  bodySource: BodySource,
  release: ReleaseTag,
  releaseNotesEnabled: boolean,
  changelogFallback: boolean,
  refs: ChangelogRefsMode,
  pipelineNotes?: Record<string, string>,
): { body?: string; useGithubNotes: boolean } {
  if (bodySource === 'none') {
    return { useGithubNotes: false };
  }

  if (bodySource === 'generated') {
    return { useGithubNotes: true };
  }

  if (bodySource === 'releaseNotes') {
    if (!releaseNotesEnabled) {
      warn('releaseNotes is not enabled in notes config but body is set to releaseNotes');
      return { useGithubNotes: true };
    }
    if (pipelineNotes) {
      const body = findNotesForTag(release, pipelineNotes);
      if (body) {
        return { body, useGithubNotes: false };
      }
    }
    warn(`No release notes found for tag ${release.tag}, falling back to GitHub auto-generated notes`);
    return { useGithubNotes: true };
  }

  if (bodySource === 'changelog') {
    const packageBody = formatChangelogForTag(release, refs);
    if (packageBody) {
      return { body: packageBody, useGithubNotes: false };
    }
    warn(`No changelog found for tag ${release.tag}, falling back to GitHub auto-generated notes`);
    return { useGithubNotes: true };
  }

  // 'auto'
  if (releaseNotesEnabled && pipelineNotes) {
    const body = findNotesForTag(release, pipelineNotes);
    if (body) {
      return { body, useGithubNotes: false };
    }
  }

  const changelogBody = changelogFallback
    ? formatChangelogForTag(release, refs, withoutPlaceholders(release.input.changelogs))
    : undefined;
  if (changelogBody) {
    if (releaseNotesEnabled) {
      warn(`No release notes found for tag ${release.tag}, falling back to its changelog`);
    }
    return { body: changelogBody, useGithubNotes: false };
  }
  warn(`No release notes or changelog match tag ${release.tag}, falling back to GitHub auto-generated notes`);
  return { useGithubNotes: true };
}

interface TagResolution {
  packageName: string;
  version: string;
}

/**
 * Matches the tag against each package's full and sanitized name, and its unscoped name when tagTemplate uses it,
 * followed by "@" or "-". The longest matching name wins, so "pkg-utils-v1.0.0" resolves to "pkg-utils" rather than
 * "pkg"; on a tie, a full name beats a sanitized one, which beats an unscoped one.
 */
function resolveTagPackage(tag: string, packageNames: string[], unscopedNames: boolean): TagResolution | null {
  let best: { resolution: TagResolution; length: number; rank: number } | null = null;
  for (const packageName of packageNames) {
    const names = [packageName, sanitizePackageName(packageName)];
    if (unscopedNames) {
      names.push(unscopedPackageName(packageName));
    }
    for (const [rank, name] of names.entries()) {
      if (best && (name.length < best.length || (name.length === best.length && rank >= best.rank))) {
        continue;
      }
      for (const separator of ['@', '-']) {
        const prefix = `${name}${separator}`;
        if (!tag.startsWith(prefix)) {
          continue;
        }
        const version = tag.slice(prefix.length);
        // "<full name>@" is the package's own tag whatever follows it.
        if ((rank === 0 && separator === '@') || startsWithVersion(version)) {
          best = { resolution: { packageName, version }, length: name.length, rank };
        }
      }
    }
  }
  return best?.resolution ?? null;
}

function startsWithPackageName(tag: string, packageName: string): boolean {
  return [packageName, sanitizePackageName(packageName), unscopedPackageName(packageName)].some(
    (name) => tag.startsWith(name) && /^[^a-z0-9]/i.test(tag.slice(name.length)),
  );
}

/** Titles use the unsanitized package name, e.g. "releasekit-version-v0.4.1" → "@releasekit/version: v0.4.1". */
function getTitleFromTag(
  tag: string,
  owner: VersionPackageUpdate | undefined,
  packageNames: string[],
  titleTemplate: string,
  unscopedNames: boolean,
): string {
  const applyTemplate = (packageName: string, version: string): string =>
    titleTemplate.replace(/\$\{packageName\}/g, packageName).replace(/\$\{version\}/g, version);

  if (owner && startsWithPackageName(tag, owner.packageName)) {
    const withV = `v${owner.newVersion}`;
    // The v must follow a separator: 'pkg-dev1.2.3' has no v prefix.
    const tagHasV = tag.endsWith(withV) && !/[a-z0-9]/i.test(tag.charAt(tag.length - withV.length - 1));
    return applyTemplate(owner.packageName, tagHasV ? withV : owner.newVersion);
  }
  if (packageNames.length > 0) {
    const resolved = resolveTagPackage(tag, packageNames, unscopedNames);
    if (resolved) {
      return applyTemplate(resolved.packageName, resolved.version);
    }
  }
  const atIndex = tag.lastIndexOf('@');
  if (atIndex === -1) {
    return tag;
  }
  return applyTemplate(tag.slice(0, atIndex), tag.slice(atIndex + 1));
}

/**
 * Returns the only filled key among the changelogs that record the tag. Older input without changelog tags falls back
 * to the owning update's package, then the package the tag names, then (for a shared or version-only tag) the only
 * filled key, unless that package has a different tag.
 */
function resolveTagKey(
  { tag, owner, shared, input, unscopedNames }: ReleaseTag,
  keys: string[],
  filled: string[],
): string | undefined {
  if (input.changelogs.some((c) => c.tag !== undefined)) {
    const tagged = input.changelogs.filter((c) => c.tag === tag && filled.includes(c.packageName));
    return tagged.length === 1 ? tagged[0]?.packageName : undefined;
  }
  if (owner) {
    return keys.includes(owner.packageName) ? owner.packageName : undefined;
  }
  const parsed = resolveTagPackage(tag, keys, unscopedNames)?.packageName;
  if (parsed !== undefined) {
    return parsed;
  }
  const sole = filled.length === 1 ? filled[0] : undefined;
  if (sole === undefined || input.updates.some((u) => u.packageName === sole && u.tag && u.tag !== tag)) {
    return undefined;
  }
  return shared || startsWithVersion(tag) ? sole : undefined;
}

function findNotesForTag(release: ReleaseTag, notes: Record<string, string>): string | undefined {
  const keys = Object.keys(notes);
  const key = resolveTagKey(
    release,
    keys,
    keys.filter((name) => notes[name]?.trim()),
  );
  return key === undefined || !notes[key]?.trim() ? undefined : notes[key];
}

/** Drops the `Update version to X` entry the version step writes for a package with no changes of its own. */
function withoutPlaceholders(changelogs: VersionPackageChangelog[]): VersionPackageChangelog[] {
  return changelogs.map((c) => ({
    ...c,
    entries: c.entries.filter((e) => !e.synthetic && e.description !== `Update version to ${c.version}`),
  }));
}

/** Without a repo URL, refs render as escaped plain text instead of links. */
function repoUrlFallback(input: VersionOutput): string | null {
  const repository = process.env.GITHUB_REPOSITORY;
  const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  return input.changelogs.find((c) => c.repoUrl)?.repoUrl ?? (repository ? `${server}/${repository}` : null);
}

function formatChangelogForTag(
  release: ReleaseTag,
  refs: ChangelogRefsMode,
  changelogs: VersionPackageChangelog[] = release.input.changelogs,
): string | undefined {
  const resolved = changelogs.map((changelog) => ({ changelog, ...resolvePackageNotes(release.input, changelog) }));
  const hasNotes = ({ changelog, projectWide, bundled }: (typeof resolved)[number]) =>
    changelog.entries.length > 0 || projectWide.length > 0 || bundled.length > 0;
  // A package with only a placeholder of its own still gets a body from its project-wide or bundled sections.
  const key = resolveTagKey(
    release,
    changelogs.map((c) => c.packageName),
    resolved.filter(hasNotes).map((r) => r.changelog.packageName),
  );
  const target = resolved.find((r) => r.changelog.packageName === key);
  if (!target || !hasNotes(target)) {
    return undefined;
  }
  const { changelog, projectWide, bundled } = target;

  const repoUrl = changelog.repoUrl ?? repoUrlFallback(release.input);
  const blocks = renderChangelogSections(changelog.entries, 3, refs, repoUrl);
  if (projectWide.length > 0) {
    blocks.push(renderChangelogBlock(PROJECT_WIDE_HEADING, 3, projectWide, refs, repoUrl));
  }
  blocks.push(...renderBundledBlocks(bundled, 3, refs, repoUrl));
  return blocks.join('\n\n');
}

/** Error strategy: CATCHES per-tag. Non-critical. */
export async function runGithubReleaseStage(ctx: PipelineContext): Promise<void> {
  const { config, cliOptions, output } = ctx;
  const dryRun = cliOptions.dryRun;

  if (!config.githubRelease.enabled) {
    debug('GitHub releases disabled in config');
    return;
  }

  // Baseline tags are pushed alongside consumer tags but are an internal source-branch marker, not a release
  // point. ctx.input.tags covers callers that bypass the git-commit stage and don't populate output.git.tags.
  const baselineSet = new Set(ctx.input.baselineTags ?? []);
  const candidateTags = output.git.tags.length > 0 ? output.git.tags : ctx.input.tags;
  const tags = candidateTags.filter((tag) => !baselineSet.has(tag));

  if (tags.length === 0) {
    info('No tags available for GitHub release');
    return;
  }

  const firstTag = tags[0];
  if (!firstTag) {
    return;
  }
  const tagsToRelease = config.githubRelease.perPackage ? tags : [firstTag];
  // One release for several tags would carry only the first tag's changelog.
  const changelogFallback = tagsToRelease.length === tags.length;

  const skipPackages = config.githubRelease.skipPackages ?? [];
  const syncTag = ctx.input.updates.length > 0 && ctx.input.updates.every((u) => !u.tag);
  const unscopedNames = config.tagTemplate?.includes('${unscopedPackageName}') ?? false;
  const titlePackageNames = [
    ...new Set([...ctx.input.changelogs.map((c) => c.packageName), ...Object.keys(ctx.releaseNotes ?? {})]),
  ];
  // A skipPackages entry may be sanitized, so a tag resolves against the real names before it is compared.
  const skipCandidates = [
    ...new Set([...ctx.input.updates.map((u) => u.packageName), ...titlePackageNames, ...skipPackages]),
  ];

  for (const tag of tagsToRelease) {
    // Defense-in-depth against argument injection: the git stage already rejects a leading `-`, but a
    // `-`-prefixed tag must never reach the `gh` argv, where cobra would parse it as a flag (e.g. -R/--repo).
    try {
      assertNotOption(tag, 'tag');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`Failed to create GitHub release for ${tag}: ${reason}`);
      ctx.output.githubReleases.push({
        tag,
        draft: config.githubRelease.draft,
        prerelease: false,
        success: false,
        reason,
      });
      continue;
    }

    const owners = ctx.input.updates.filter((u) => u.tag === tag);
    const owner = owners.length === 1 ? owners[0] : undefined;

    // Tags are still created (the next release's changelog range needs them) and npm publish still runs.
    if (skipPackages.length > 0) {
      const tagPackage = owner?.packageName ?? resolveTagPackage(tag, skipCandidates, unscopedNames)?.packageName;
      const skipped = tagPackage && skipPackages.find((name) => matchesPackageName(name, tagPackage));
      if (skipped) {
        debug(`Skipping GitHub release for ${skipped} (listed in githubRelease.skipPackages)`);
        continue;
      }
    }

    // Bounded length and quantifiers guard against ReDoS.
    const MAX_TAG_LENGTH = 1000;
    const truncatedTag = tag.length > MAX_TAG_LENGTH ? tag.slice(0, MAX_TAG_LENGTH) : tag;
    const versionMatch = truncatedTag.match(/(\d{1,20}\.\d{1,20}\.\d{1,20}(?:[-+.]?[a-zA-Z0-9.-]{0,100})?)$/);
    const version = versionMatch?.[1] ?? '';
    const isPreRel =
      config.githubRelease.prerelease === 'auto'
        ? Boolean(version) && isPrerelease(version)
        : config.githubRelease.prerelease;

    const result: GitHubReleaseResult = {
      tag,
      draft: config.githubRelease.draft,
      prerelease: isPreRel,
      success: false,
    };

    const ghArgs = ['release', 'create', tag];
    ghArgs.push(
      '--title',
      getTitleFromTag(tag, owner, titlePackageNames, config.githubRelease.titleTemplate, unscopedNames),
    );

    if (config.githubRelease.draft) {
      ghArgs.push('--draft');
    }

    if (isPreRel) {
      ghArgs.push('--prerelease');
    }

    const releaseNotesEnabled = !!(ctx.releaseNotes && Object.keys(ctx.releaseNotes).length > 0);
    const { body, useGithubNotes } = resolveNotes(
      config.githubRelease.body,
      {
        tag,
        owner,
        shared: owners.length > 1 || (owners.length === 0 && syncTag),
        input: ctx.input,
        unscopedNames,
      },
      releaseNotesEnabled,
      changelogFallback,
      config.changelogRefs,
      ctx.releaseNotes,
    );
    if (!body && useGithubNotes) {
      ghArgs.push('--generate-notes');
    }

    // Leave an existing release alone so re-runs stay idempotent.
    if (!dryRun) {
      const viewResult = await execCommandSafe('gh', ['release', 'view', tag], { dryRun: false });
      if (viewResult.exitCode === 0) {
        info(`GitHub release for ${tag} already exists, skipping`);
        result.success = true;
        ctx.output.githubReleases.push(result);
        continue;
      }
    }

    let notesFile: ReturnType<typeof writeReleaseNotesFile> | undefined;
    try {
      if (body) {
        notesFile = writeReleaseNotesFile(body);
        if (notesFile.truncated) {
          warn(`Release body for ${tag} is over GitHub's 125,000-character limit, truncated it`);
        }
        ghArgs.push('--notes-file', notesFile.path);
      }
      const execResult = await execCommand('gh', ghArgs, {
        dryRun,
        label: `gh release create ${tag}`,
      });

      result.success = true;
      if (!dryRun && execResult.stdout.trim()) {
        result.url = execResult.stdout.trim();
      }

      if (!dryRun) {
        success(`Created GitHub release for ${tag}`);
      }
    } catch (error) {
      result.reason = error instanceof Error ? error.message : String(error);
      warn(`Failed to create GitHub release for ${tag}: ${result.reason}`);
    } finally {
      notesFile?.cleanup();
    }

    ctx.output.githubReleases.push(result);
  }
}
