import { info, success } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { createPublishError, PublishError, PublishErrorCode } from './errors/index.js';
import type { GitConfig, PipelineContext } from './types.js';
import { detectGitPushMethod } from './utils/auth.js';
import { runGit } from './utils/git.js';

export interface PushTarget {
  remote: string;
  /** The remote, or its URL carrying the `httpsTokenEnv` token. Never log it. */
  url: string;
}

/** The repository a run releases from: its push target, branch and release commit are each resolved once. */
export interface ReleaseRepo {
  /** Read on first use, so call it only once the release commit exists. */
  head(): Promise<string>;
  pushTarget(): Promise<PushTarget>;
  branch(): Promise<string>;
  /** Tags HEAD. A tag already at HEAD is kept, and a local one elsewhere is replaced only if the remote lacks it. */
  createTags(tags: readonly string[], onTagged: (tag: string) => void): Promise<void>;
  pushBranch(): Promise<string>;
  pushTag(tag: string): Promise<void>;
}

export interface ReleaseRepoOptions {
  gitConfig: GitConfig;
  cwd: string;
  dryRun: boolean;
  git?: Git;
}

function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => {
    result ??= fn();
    return result;
  };
}

function toGithubAuthedUrl(remoteUrl: string, token: string): string | undefined {
  try {
    const url = new URL(remoteUrl);
    if (url.protocol !== 'https:' || url.host !== 'github.com') {
      return undefined;
    }
    // GitHub's recommended username for token auth.
    url.username = 'x-access-token';
    url.password = token;
    return url.toString();
  } catch {
    return undefined;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createReleaseRepo({ gitConfig, cwd, dryRun, git = createGitCli() }: ReleaseRepoOptions): ReleaseRepo {
  const { remote } = gitConfig;

  const pushTarget = once(async (): Promise<PushTarget> => {
    let pushMethod = gitConfig.pushMethod;
    if (pushMethod === 'auto') {
      pushMethod = await detectGitPushMethod(remote, cwd).catch(() => 'https' as const);
    }
    const token = gitConfig.httpsTokenEnv ? process.env[gitConfig.httpsTokenEnv] : undefined;
    if (pushMethod === 'https' && token) {
      const remoteUrl = (await git.remoteUrl(remote, cwd)) ?? '';
      return { remote, url: toGithubAuthedUrl(remoteUrl, token) ?? remote };
    }
    return { remote, url: remote };
  });

  const head = once(() => git.headSha(cwd));

  const branch = once(async () => {
    const configured = gitConfig.branch;
    if (configured) {
      return configured;
    }
    const current = await git.currentBranch(cwd);
    if (current === 'HEAD') {
      throw createPublishError(
        PublishErrorCode.GIT_PUSH_ERROR,
        'Cannot push: repository is in a detached HEAD state. Set git.branch in your config or pass --branch <name>.',
      );
    }
    return current;
  });

  async function pushing<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (error) {
      if (error instanceof PublishError) {
        throw error;
      }
      // Wrapped so the failure report labels the stage `git-push`, not `unknown`.
      throw createPublishError(PublishErrorCode.GIT_PUSH_ERROR, messageOf(error));
    }
  }

  async function readRemoteTags(): Promise<Record<string, string>> {
    try {
      // The push URL, so the read authenticates as the push does.
      return await git.remoteTags((await pushTarget()).url, cwd);
    } catch (error) {
      throw createPublishError(
        PublishErrorCode.GIT_TAG_ERROR,
        `Couldn't list the tags on ${remote}: ${messageOf(error)}`,
      );
    }
  }

  async function createTags(tags: readonly string[], onTagged: (tag: string) => void): Promise<void> {
    const headSha = dryRun || tags.length === 0 ? undefined : await head();
    // Without pushes there's no remote tag to collide with.
    const remoteTags = headSha && gitConfig.push ? await readRemoteTags() : undefined;
    const taken = tags.filter((tag) => remoteTags?.[tag] !== undefined && remoteTags[tag] !== headSha);
    if (taken.length > 0) {
      throw createPublishError(
        PublishErrorCode.GIT_TAG_EXISTS,
        taken
          .map(
            (tag) =>
              `Tag ${tag} already exists on ${remote} at a different commit (${remoteTags?.[tag]}) than HEAD (${headSha})`,
          )
          .join('; '),
      );
    }

    for (const tag of tags) {
      let replace = false;
      if (headSha && (await git.refExists(`refs/tags/${tag}`, cwd))) {
        // A log failure falls through to the checks below rather than throwing a raw GitError.
        const tagSha = await git
          .log({ range: tag, format: '%H', extraArgs: ['-1'], cwd })
          .then((out) => out.trim())
          .catch(() => '');
        if (tagSha === headSha) {
          info(`Tag ${tag} already exists at current commit, skipping`);
          onTagged(tag);
          continue;
        }
        // Without the remote's tags, a local tag can't be told apart from a released one.
        if (!remoteTags) {
          throw createPublishError(
            PublishErrorCode.GIT_TAG_ERROR,
            `Tag ${tag} already exists at a different commit (${tagSha}) than current HEAD (${headSha})`,
          );
        }
        info(`Replacing tag ${tag} at ${tagSha}, which was never pushed`);
        replace = true;
      }

      try {
        await runGit(dryRun, `git tag ${tag}`, () => git.tag(tag, { message: `Release ${tag}`, force: replace, cwd }));
      } catch (error) {
        throw createPublishError(PublishErrorCode.GIT_TAG_ERROR, `Failed to create tag ${tag}: ${messageOf(error)}`);
      }
      onTagged(tag);
      if (!dryRun) {
        success(`Created tag: ${tag}`);
      }
    }
  }

  return {
    head,
    pushTarget,
    branch,
    createTags,
    pushBranch: () =>
      pushing(async () => {
        const name = await branch();
        const { url } = await pushTarget();
        await runGit(dryRun, `git push ${remote} ${name}`, () => git.push({ remote: url, ref: name, cwd }));
        return name;
      }),
    pushTag: (tag) =>
      pushing(async () => {
        const { url } = await pushTarget();
        await runGit(dryRun, `git push ${remote} refs/tags/${tag}`, () =>
          git.push({ remote: url, ref: `refs/tags/${tag}`, cwd }),
        );
      }),
  };
}

/** The pipeline creates the repo up front so per-package contexts share it; a stage run on its own creates it here. */
export function releaseRepoOf(ctx: PipelineContext): ReleaseRepo {
  ctx.repo ??= createReleaseRepo({ gitConfig: ctx.config.git, cwd: ctx.cwd, dryRun: ctx.cliOptions.dryRun });
  return ctx.repo;
}
