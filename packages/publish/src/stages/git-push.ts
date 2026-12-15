import { info, success } from '@releasekit/core';
import { releaseRepoOf } from '../release-repo.js';
import type { PipelineContext } from '../types.js';

function pushesBranch(ctx: PipelineContext): boolean {
  return ctx.output.git.committed || ctx.releaseCommitReused === true;
}

/** Resolves what the pushes need before anything publishes, so a detached HEAD fails first. */
export async function preparePush(ctx: PipelineContext): Promise<void> {
  if (!ctx.config.git.push) {
    return;
  }
  const repo = releaseRepoOf(ctx);
  await repo.pushTarget();
  if (pushesBranch(ctx)) {
    await repo.branch();
  }
}

async function pushBranch(ctx: PipelineContext): Promise<string> {
  const branch = await releaseRepoOf(ctx).pushBranch();
  ctx.output.git.branch = branch;
  ctx.output.git.remote = ctx.config.git.remote;
  return branch;
}

export async function pushPackageTag(tag: string, ctx: PipelineContext): Promise<void> {
  if (!ctx.config.git.push) {
    return;
  }
  // Branch before tag, as in runGitPushStage. A no-op once the remote is up to date, so safe to repeat per package.
  if (pushesBranch(ctx)) {
    await pushBranch(ctx);
  }
  await releaseRepoOf(ctx).pushTag(tag);
  ctx.output.git.pushed = true;
}

/** Error strategy: THROWS. */
export async function runGitPushStage(ctx: PipelineContext): Promise<void> {
  const { config, cliOptions, output } = ctx;

  if (!config.git.push) {
    info('Git push disabled in config, skipping');
    return;
  }

  if (!pushesBranch(ctx) && output.git.tags.length === 0) {
    info('Nothing to push (no commits or tags created)');
    return;
  }

  // Branch before tags, so a tag never points at a commit absent from the branch and a branch rejected by a
  // concurrent push or ruleset aborts before any tag lands (orphan tags with `git.pushed` false get no GitHub
  // release). Standing-PR mode pushes tags only, so it never resolves the branch or trips the detached-HEAD check.
  const branch = pushesBranch(ctx) ? await pushBranch(ctx) : undefined;
  for (const tag of new Set(output.git.tags)) {
    await releaseRepoOf(ctx).pushTag(tag);
  }

  output.git.pushed = true;
  if (!cliOptions.dryRun) {
    success(`Pushed to ${config.git.remote}${branch ? `/${branch}` : ''}`);
  }
}
