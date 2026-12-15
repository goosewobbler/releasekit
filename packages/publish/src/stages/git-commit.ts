import * as path from 'node:path';
import { runFormatCommand } from '@releasekit/config';
import { info, success } from '@releasekit/core';
import { createGitCli, type Git } from '@releasekit/git';
import { createPublishError, PublishErrorCode } from '../errors/index.js';
import { releaseRepoOf } from '../release-repo.js';
import type { PipelineContext } from '../types.js';
import { runGit } from '../utils/git.js';
import { updateManifests } from '../utils/manifests.js';

async function hasStagedChanges(git: Git, cwd: string): Promise<boolean> {
  try {
    return await git.hasStagedChanges(cwd);
  } catch (error) {
    throw createPublishError(
      PublishErrorCode.GIT_COMMIT_ERROR,
      `git diff --cached failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The subject `git log --format=%s` shows for this message: its first paragraph, with the lines joined by spaces. */
function subjectOf(message: string): string {
  const lines = message.split('\n').map((line) => line.trimEnd());
  const start = lines.findIndex((line) => line !== '');
  const paragraph = start === -1 ? [] : lines.slice(start);
  const end = paragraph.indexOf('');
  return (end === -1 ? paragraph : paragraph.slice(0, end)).join(' ').trim();
}

async function assertHeadIsReleaseCommit(git: Git, commitMessage: string, cwd: string): Promise<void> {
  const subject = subjectOf(commitMessage);
  const headSubject = await git
    .log({ range: 'HEAD', format: '%s', extraArgs: ['-1'], cwd })
    .then((out) => out.trim())
    .catch(() => '');
  if (headSubject !== subject) {
    throw createPublishError(
      PublishErrorCode.GIT_COMMIT_ERROR,
      `Nothing to commit, and HEAD ("${headSubject}") is not the release commit ("${subject}")`,
    );
  }
}

/** Error strategy: THROWS. Git is a prerequisite - failure halts pipeline. */
export async function runGitCommitStage(ctx: PipelineContext): Promise<void> {
  const { input, config, cliOptions, cwd } = ctx;
  const dryRun = cliOptions.dryRun;
  const skipHooks = config.git.skipHooks ?? false;
  const skipCommit = cliOptions.skipGitCommit ?? false;
  const git = createGitCli();

  // Standing-PR publish skips the commit: the squash merge already put it on the remote. `committed` stays false so
  // the push stage pushes only tags, since a branch push could race a concurrent one and strand the tags behind it.
  if (!skipCommit) {
    if (!input.commitMessage) {
      info('No commit message provided, skipping git commit');
      return;
    }
    const filePaths = [...new Set(input.updates.flatMap((u) => updateManifests(u)))].map((f) => path.resolve(cwd, f));
    if (ctx.additionalFiles) {
      filePaths.push(...ctx.additionalFiles.map((f) => path.resolve(cwd, f)));
    }

    if (filePaths.length === 0) {
      info('No files to commit');
      return;
    }

    const { formatCommand } = config.git;
    if (formatCommand) {
      const files = [...new Set(filePaths)].map((f) => path.relative(cwd, f));
      if (dryRun) {
        info(`[DRY RUN] Would run git.formatCommand on ${files.length} file(s)`);
      } else {
        try {
          await runFormatCommand(formatCommand, files, cwd);
        } catch (error) {
          throw createPublishError(
            PublishErrorCode.GIT_COMMIT_ERROR,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }

    try {
      await runGit(dryRun, `git add ${filePaths.length} file(s)`, () => git.add(filePaths, cwd));
    } catch (error) {
      throw createPublishError(
        PublishErrorCode.GIT_COMMIT_ERROR,
        `git add failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // A dry run stages nothing, so the index can't be checked; assume there's something to commit.
    if (dryRun || (await hasStagedChanges(git, cwd))) {
      try {
        await runGit(dryRun, `git commit -m "${input.commitMessage}"`, () =>
          git.commit(input.commitMessage as string, { cwd, skipHooks }),
        );
        ctx.output.git.committed = true;
        if (!dryRun) {
          success('Created git commit');
        }
      } catch (error) {
        throw createPublishError(
          PublishErrorCode.GIT_COMMIT_ERROR,
          `git commit failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      await assertHeadIsReleaseCommit(git, input.commitMessage, cwd);
      ctx.releaseCommitReused = true;
      info('Nothing to commit: HEAD is already the release commit, reusing it');
    }
  }

  const repo = releaseRepoOf(ctx);
  if (!dryRun) {
    try {
      ctx.output.git.commitSha = await repo.head();
    } catch (error) {
      throw createPublishError(
        PublishErrorCode.GIT_COMMIT_ERROR,
        `Failed to read release commit SHA: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Baseline tags share the release commit but stay separate on VersionOutput so github-release can skip them.
  await repo.createTags([...input.tags, ...(input.baselineTags ?? [])], (tag) => ctx.output.git.tags.push(tag));
}
