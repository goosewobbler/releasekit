import type { ReleaseConfig } from '@releasekit/config';
import { describe, expect, it } from 'vitest';
import type { GateOutput } from '../../src/gate/gate.js';
import { effectiveReleaseOptions } from '../../src/release-options.js';
import type { ReleaseOptions } from '../../src/types.js';

const flags: ReleaseOptions = {
  dryRun: false,
  sync: false,
  skipNotes: false,
  skipPublish: false,
  skipGit: false,
  skipGithubRelease: false,
  skipVerification: false,
  json: false,
  verbose: false,
  quiet: false,
  projectDir: '/project',
};

const verdict: GateOutput = {
  shouldRelease: true,
  bump: 'minor',
  stable: false,
  prerelease: true,
  target: 'label-target',
  labels: [],
  prNumbers: [1],
  evaluations: [],
};

describe('effectiveReleaseOptions', () => {
  it.each<[string, Partial<ReleaseOptions>, Partial<ReleaseOptions>]>([
    ["the labels' bump and channel", {}, { bump: 'minor', stable: false, prerelease: true }],
    ['--bump alone', { bump: 'major' }, { bump: 'major', stable: undefined, prerelease: undefined }],
    ['--stable alone', { stable: true }, { bump: undefined, stable: true, prerelease: undefined }],
    ['--prerelease alone', { prerelease: 'beta' }, { bump: undefined, stable: undefined, prerelease: 'beta' }],
  ])('should release with %s', (_label, given, expected) => {
    const { bump, stable, prerelease } = effectiveReleaseOptions({ ...flags, ...given }, { verdict });

    expect({ bump, stable, prerelease }).toEqual(expected);
  });

  it.each<[string, Partial<ReleaseOptions>, string | undefined, string | undefined]>([
    ["the label's target", {}, undefined, 'label-target'],
    ['--target over the label', { target: 'flag-target' }, undefined, 'flag-target'],
    ['--scope over both', { target: 'flag-target' }, 'scope-target', 'scope-target'],
  ])('should target %s', (_label, given, scopeTarget, expected) => {
    expect(effectiveReleaseOptions({ ...flags, ...given }, { verdict, scopeTarget }).target).toBe(expected);
  });

  it('should skip packages already released at the pushed commit only when a PR decides', () => {
    expect(effectiveReleaseOptions(flags, { verdict, pushedSha: 'abc' }).skipReleasedAfter).toBe('abc');
    expect(effectiveReleaseOptions(flags, { pushedSha: 'abc' }).skipReleasedAfter).toBeUndefined();
  });

  it.each<[string, Partial<ReleaseOptions>, unknown, Partial<ReleaseOptions>]>([
    ['nothing by default', {}, undefined, {}],
    ['steps left out', {}, { steps: ['version'] }, { skipNotes: true, skipPublish: true }],
    [
      "what ci turns off, even if it's a step",
      {},
      { steps: ['version', 'notes', 'publish'], ci: { notes: false, githubRelease: false } },
      { skipNotes: true, skipGithubRelease: true },
    ],
    [
      'what a flag skips, even if config runs it',
      { skipNotes: true, skipPublish: true, skipGithubRelease: true },
      { steps: ['version', 'notes', 'publish'], ci: { notes: true, githubRelease: true } },
      { skipNotes: true, skipPublish: true, skipGithubRelease: true },
    ],
  ])('should skip %s', (_label, given, releaseConfig, expected) => {
    const { skipNotes, skipPublish, skipGithubRelease } = effectiveReleaseOptions(
      { ...flags, ...given },
      { releaseConfig: releaseConfig as ReleaseConfig },
    );

    expect({ skipNotes, skipPublish, skipGithubRelease }).toEqual({
      skipNotes: false,
      skipPublish: false,
      skipGithubRelease: false,
      ...expected,
    });
  });
});
