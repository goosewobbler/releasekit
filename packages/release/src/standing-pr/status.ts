import { warn } from '@releasekit/core';
import type { CommitStatusState, Forge } from '@releasekit/forge';

const STATUS_CONTEXT = 'releasekit/standing-pr';

export type { CommitStatusState };

export async function postStandingPRStatus(
  forge: Forge,
  sha: string,
  state: CommitStatusState,
  description: string,
): Promise<void> {
  // GitHub caps a status description at 140 characters.
  await forge.setCommitStatus({ sha, state, description: description.slice(0, 140), context: STATUS_CONTEXT });
}

export async function postStandingPRStatusSafe(
  forge: Forge,
  sha: string,
  state: CommitStatusState,
  description: string,
): Promise<void> {
  try {
    await postStandingPRStatus(forge, sha, state, description);
  } catch (err) {
    warn(`Failed to post commit status: ${err instanceof Error ? err.message : String(err)}`);
  }
}
