import type { ReleaseType, VersionOutput } from '@releasekit/core';
import type { Workspace } from '@releasekit/version';
import type { ReleaseOptions, ReleaseOutput } from './types.js';

export interface NotesStepResult {
  packageNotes: Record<string, string>;
  releaseNotes?: Record<string, string>;
  files: string[];
}

/** Skips discovery when given a `workspace` loaded from the same project and config. */
export async function runVersionStep(options: ReleaseOptions, workspace?: Workspace): Promise<VersionOutput> {
  const { loadConfig, VersionEngine, enableJsonOutput, getJsonData } = await import('@releasekit/version');

  enableJsonOutput(options.dryRun);

  const config = loadConfig({ cwd: options.projectDir, configPath: options.config });

  const targets: string[] = options.target ? options.target.split(',').map((t) => t.trim()) : [];

  const runOptions = {
    bump: options.bump as ReleaseType | undefined,
    prerelease: options.prerelease,
    stable: options.stable,
    graduate: options.graduate,
    prereleaseScope: options.prereleaseScope,
    allowFirstBump: options.allowFirstBump,
    dryRun: options.dryRun,
    sync: options.sync,
    targets,
    baseRef: options.baseRef,
    includePrerequisites: options.includePrerequisites,
    exclude: options.exclude,
    skipReleasedAfter: options.skipReleasedAfter,
  };

  const engine = new VersionEngine(config, runOptions, workspace);
  const packages = await engine.getWorkspacePackages();
  const resolvedCount = packages.length;

  if (resolvedCount === 0) {
    throw new Error('No packages found in workspace');
  }

  await engine.run();

  return getJsonData() as VersionOutput;
}

export async function runNotesStep(
  versionOutput: VersionOutput,
  options: ReleaseOptions,
  { linkReleases = true }: { linkReleases?: boolean } = {},
): Promise<NotesStepResult> {
  const { versionOutputToChangelogInput, runPipeline, loadConfig } = await import('@releasekit/notes');

  const config = loadConfig(options.projectDir, options.config);
  if (!linkReleases) {
    config.githubRelease = undefined;
  }

  const input = versionOutputToChangelogInput(versionOutput);
  const result = await runPipeline(input, config, options.dryRun, {
    skipReleaseNotes: options.skipReleaseNotes,
    skipChangelogs: options.skipChangelogs,
    releaseNotesFor: options.releaseNotesFor,
  });

  return { packageNotes: result.packageNotes, releaseNotes: result.releaseNotes, files: result.files };
}

export async function runPublishStep(
  versionOutput: VersionOutput,
  options: ReleaseOptions,
  releaseNotes?: Record<string, string>,
  additionalFiles?: string[],
): Promise<ReleaseOutput['publishOutput']> {
  const { runPipeline, loadConfig } = await import('@releasekit/publish');

  const config = loadConfig({ cwd: options.projectDir, configPath: options.config });

  if (options.branch) {
    config.git.branch = options.branch;
  }

  const publishOptions = {
    dryRun: options.dryRun,
    registry: 'all' as const,
    npmAuth: options.npmAuth ?? 'auto',
    skipGit: options.skipGit,
    skipGitCommit: options.skipGitCommit,
    skipPublish: false,
    skipGithubRelease: options.skipGithubRelease,
    skipVerification: options.skipVerification,
    json: options.json,
    verbose: options.verbose,
    releaseNotes,
    additionalFiles,
  };

  return runPipeline(versionOutput, config, publishOptions);
}
