import type { Forge } from '@releasekit/forge';
import { getGitHubContext } from './git.js';
import { findMergedPRsForCommit, forgeFor, PRLookupError } from './github.js';
import { readGitHubEvent } from './github-event.js';

/** What a release run answers to, resolved once so the gate, the version step and the failure report agree on it. */
export interface ReleaseTrigger {
  forge: Forge;
  /** Null outside GitHub Actions. */
  pushedSha: string | null;
  /** The commit a triggering workflow run tested, on `workflow_run` events. */
  testedSha?: string;
  /** The commit the run releases: the tested one, else the pushed one. */
  releaseSha: string | null;
  /** A `workflow_dispatch` run, which no merged PR has a say in. */
  manual: boolean;
  /** The release commit's merged PRs, looked up once; a failed lookup throws a {@link PRLookupError}. */
  mergedPRs(): Promise<number[]>;
}

/** `context` when there is no repository or commit to look at, `token` when only the token is missing. */
export type TriggerResolution = { trigger: ReleaseTrigger } | { trigger?: undefined; missing: 'context' | 'token' };

export function resolveReleaseTrigger(): TriggerResolution {
  const context = getGitHubContext();
  if (!context?.token) {
    return { missing: context?.sha ? 'token' : 'context' };
  }

  const forge = forgeFor(context);
  const testedSha = workflowRunHeadSha();
  const releaseSha = testedSha ?? context.sha;
  let prs: Promise<number[]> | undefined;
  return {
    trigger: {
      forge,
      pushedSha: context.sha,
      testedSha,
      releaseSha,
      manual: process.env.GITHUB_EVENT_NAME === 'workflow_dispatch',
      mergedPRs: () => {
        prs ??= releaseSha ? lookUpMergedPRs(forge, releaseSha) : Promise.resolve([]);
        return prs;
      },
    },
  };
}

function workflowRunHeadSha(): string | undefined {
  if (process.env.GITHUB_EVENT_NAME !== 'workflow_run') {
    return undefined;
  }
  return readGitHubEvent<{ workflow_run?: { head_sha?: string } }>()?.workflow_run?.head_sha;
}

async function lookUpMergedPRs(forge: Forge, sha: string): Promise<number[]> {
  try {
    return await findMergedPRsForCommit(forge, sha);
  } catch (err) {
    throw new PRLookupError(
      `Could not look up the PR for ${sha}: ${err instanceof Error ? err.message : String(err)}. ` +
        'Grant the workflow token `pull-requests: read`.',
    );
  }
}
