import type { ReleaseConfig } from '@releasekit/config';
import type { GateOutput } from './gate/gate.js';
import type { ReleaseOptions } from './types.js';

export interface DerivedReleaseInputs {
  /** What `--scope` resolves to. */
  scopeTarget?: string;
  /** Absent when no merged PR has a say, so commits and flags alone decide. */
  verdict?: GateOutput;
  pushedSha?: string | null;
  releaseConfig?: ReleaseConfig;
}

/**
 * The options a release runs with. CLI flags win over the PR's labels: `--bump`, `--stable` or `--prerelease` replace
 * its bump and channel, `--scope` or `--target` its scope. Config can only add skips, never undo a flag.
 */
export function effectiveReleaseOptions(flags: ReleaseOptions, derived: DerivedReleaseInputs): ReleaseOptions {
  const { scopeTarget, verdict, pushedSha, releaseConfig } = derived;
  const { steps, ci } = releaseConfig ?? {};
  const flagsSetVersion = flags.bump !== undefined || !!flags.stable || flags.prerelease !== undefined;
  return {
    ...flags,
    ...(verdict && !flagsSetVersion
      ? { bump: verdict.bump, stable: verdict.stable, prerelease: verdict.prerelease }
      : {}),
    target: scopeTarget ?? flags.target ?? verdict?.target,
    skipReleasedAfter: verdict ? (pushedSha ?? undefined) : flags.skipReleasedAfter,
    skipNotes: flags.skipNotes || (!!steps && !steps.includes('notes')) || ci?.notes === false,
    skipPublish: flags.skipPublish || (!!steps && !steps.includes('publish')),
    skipGithubRelease: flags.skipGithubRelease || ci?.githubRelease === false,
  };
}
