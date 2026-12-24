import type { ReleaseKitConfig } from '@releasekit/config';
import { assertLlmModel, loadConfig as loadReleaseKitConfig, runsLlmTasks } from '@releasekit/config';
import type { VersionOutput } from '@releasekit/core';
import { error, info, setJsonMode, setLogLevel, setQuietMode, success, warn } from '@releasekit/core';
import { PipelineError } from '@releasekit/publish';
import { postFailureReport, resolveFailureReportIfPresent } from './failure-report/post.js';
import { decideFromMergedPRs, type GateOutput } from './gate/gate.js';
import { headSkipPattern } from './git.js';
import { resolveScopeFlag } from './label-utils.js';
import { markFeederPreviewsStale } from './preview/stale.js';
import { authorizePublish } from './publish-authorization.js';
import { effectiveReleaseOptions } from './release-options.js';
import { type ReleaseTrigger, resolveReleaseTrigger, type TriggerResolution } from './release-trigger.js';
import { mergeNotesRegions } from './standing-pr/notes-region.js';
import { runNotesStep, runPublishStep, runVersionStep } from './steps.js';
import type { ReleaseOptions, ReleaseOutput } from './types.js';
import { publishableUpdates } from './version-display.js';

/** The PR whose release this is; none on a manual run, or when the lookup fails. */
async function triggeringPR(trigger: ReleaseTrigger): Promise<number | undefined> {
  if (trigger.manual) {
    return undefined;
  }
  try {
    return (await trigger.mergedPRs())[0];
  } catch {
    // Without the PR the failure report still reaches the step summary.
    return undefined;
  }
}

/** Never throws: the caller re-throws the original pipeline error. */
async function reportReleaseFailure(
  trigger: ReleaseTrigger | undefined,
  versionOutput: VersionOutput,
  err: PipelineError,
): Promise<void> {
  if (!trigger) {
    warn('No GitHub context — publish-failure report not surfaced');
    return;
  }
  try {
    const prNumber = await triggeringPR(trigger);
    // With no triggering PR the report goes to the workflow step summary.
    const mode = prNumber !== undefined ? 'direct' : 'manual';
    await postFailureReport({ forge: trigger.forge, mode, prNumber }, versionOutput, err);
  } catch (reportErr) {
    warn(
      `Failed to surface publish-failure report: ${reportErr instanceof Error ? reportErr.message : String(reportErr)}`,
    );
  }
}

async function resolveFailureReport(trigger: ReleaseTrigger | undefined, versionOutput: VersionOutput): Promise<void> {
  if (!trigger) {
    return;
  }
  try {
    const prNumber = await triggeringPR(trigger);
    if (prNumber !== undefined) {
      await resolveFailureReportIfPresent(trigger.forge, prNumber, versionOutput);
    }
  } catch (err) {
    warn(`Failed to resolve prior publish-failure report: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The trigger when merged PRs have a say, else undefined, so commits and flags alone decide. */
function labelTrigger({ trigger, ...resolution }: TriggerResolution): ReleaseTrigger | undefined {
  if (!trigger) {
    if ('missing' in resolution && resolution.missing === 'token') {
      warn('No GITHUB_TOKEN available, so merged PR labels are ignored');
    }
    return undefined;
  }
  if (!trigger.pushedSha) {
    return undefined;
  }
  if (trigger.manual) {
    info('Manual workflow_dispatch release: merged PR labels are ignored');
    return undefined;
  }
  return trigger;
}

type GateDecision = { release: false } | { release: true; verdict?: GateOutput };

async function decideRelease(
  options: ReleaseOptions,
  releaseKitConfig: ReleaseKitConfig,
  resolution: TriggerResolution,
): Promise<GateDecision> {
  const trigger = options.skipGate ? undefined : labelTrigger(resolution);
  if (!trigger) {
    const matched = await headSkipPattern(options.projectDir, releaseKitConfig.release?.ci?.skipPatterns);
    if (matched) {
      info(`Skipping release: commit message matches skip pattern "${matched}"`);
    }
    return { release: !matched };
  }

  // A failed lookup throws rather than releasing from commits: labels can block or change a release, and a re-run is
  // cheaper than a wrong version.
  const verdict = await decideFromMergedPRs({ trigger, releaseKitConfig, projectDir: options.projectDir });
  if (verdict.blocked) {
    warn(`Release blocked: ${verdict.reason}`);
    return { release: false };
  }
  await authorizePublish(trigger.forge, {
    phase: 'direct',
    verdict,
    config: releaseKitConfig,
    dryRun: options.dryRun,
  });
  if (!verdict.shouldRelease) {
    info(`Not releasing: ${verdict.reason}`);
    return { release: false };
  }
  return { release: true, verdict };
}

function configureLogging({ verbose, quiet, json }: ReleaseOptions): void {
  if (verbose) {
    setLogLevel('debug');
  }
  if (quiet) {
    setQuietMode(true);
  }
  if (json) {
    setJsonMode(true);
  }
}

/** Null when there is nothing to release. */
async function runVersionPhase(
  options: ReleaseOptions,
  config: ReleaseKitConfig,
): Promise<{ versionOutput: VersionOutput; versionFiles: string[] } | null> {
  // Always dryRun: writes are captured as pending so every early-exit guard runs before the repo is touched.
  info('Running version analysis...');
  const versionOutput = await runVersionStep({ ...options, dryRun: true });
  // Restore the caller's intent; notes and publish inspect this flag.
  versionOutput.dryRun = options.dryRun ?? false;

  if (versionOutput.updates.length === 0) {
    info('No releasable changes found');
    return null;
  }

  const publishableCount = publishableUpdates(versionOutput).length;
  const minChanges = config.release?.ci?.minChanges;
  if (minChanges !== undefined && publishableCount < minChanges) {
    info(`Skipping release: ${publishableCount} package(s) to update, minimum is ${minChanges}`);
    return null;
  }

  // Before the writes land, so a missing model leaves the working tree untouched.
  const llm = config.notes?.releaseNotes ? config.notes.releaseNotes.llm : undefined;
  if (!options.skipNotes && llm && runsLlmTasks(llm, options.skipReleaseNotes)) {
    assertLlmModel(llm);
  }

  // All guards passed: land the captured writes exactly once.
  let versionFiles: string[] = [];
  if (!options.dryRun) {
    const { flushPendingWrites } = await import('@releasekit/version');
    versionFiles = flushPendingWrites();
  }

  info(`Found ${versionOutput.updates.length} package update(s)`);
  for (const update of versionOutput.updates) {
    const annotation = update.action ? ` (${update.action})` : '';
    info(`  ${update.packageName} → ${update.newVersion}${annotation}`);
  }
  return { versionOutput, versionFiles };
}

async function runNotesPhase(
  options: ReleaseOptions,
  versionOutput: VersionOutput,
): Promise<Pick<ReleaseOutput, 'notesGenerated' | 'packageNotes' | 'releaseNotes'> & { notesFiles: string[] }> {
  let notes: Awaited<ReturnType<typeof runNotesStep>> | undefined;
  if (!options.skipNotes) {
    info('Generating release notes...');
    notes = await runNotesStep(versionOutput, options);
    success('Release notes generated');
  }

  let releaseNotes = notes?.releaseNotes;
  // Draft-edited notes win per package; merged here so they reach both the publish step and the return value.
  if (options.editedNotes && Object.keys(options.editedNotes).length > 0) {
    releaseNotes = mergeNotesRegions(releaseNotes ?? {}, options.editedNotes);
    info(`Using human-edited release notes for ${Object.keys(options.editedNotes).length} package(s) from the draft.`);
  }
  return { notesGenerated: !!notes, packageNotes: notes?.packageNotes, releaseNotes, notesFiles: notes?.files ?? [] };
}

export async function runRelease(
  flags: ReleaseOptions,
  resolution: TriggerResolution = resolveReleaseTrigger(),
): Promise<ReleaseOutput | null> {
  configureLogging(flags);

  let config: ReleaseKitConfig;
  try {
    config = loadReleaseKitConfig({ cwd: flags.projectDir, configPath: flags.config });
  } catch (err) {
    error(`Failed to load release config: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }

  const { trigger } = resolution;
  const scopeTarget = flags.scope ? resolveScopeFlag(flags.scope, config.ci?.scopeLabels) : undefined;
  const decision = await decideRelease(flags, config, resolution);
  if (!decision.release) {
    return null;
  }
  const options = effectiveReleaseOptions(flags, {
    scopeTarget,
    verdict: decision.verdict,
    pushedSha: trigger?.pushedSha,
    releaseConfig: config.release,
  });

  const versioned = await runVersionPhase(options, config);
  if (!versioned) {
    return null;
  }
  const { versionOutput, versionFiles } = versioned;
  const { notesFiles, ...notes } = await runNotesPhase(options, versionOutput);
  if (options.skipPublish) {
    return { versionOutput, ...notes };
  }

  let publishOutput: ReleaseOutput['publishOutput'];
  info('Publishing...');
  try {
    // Stage what `updates` misses, e.g. a hybrid's Cargo.toml.
    publishOutput = await runPublishStep(versionOutput, options, notes.releaseNotes, [...versionFiles, ...notesFiles]);
  } catch (err) {
    if (err instanceof PipelineError && !options.dryRun) {
      await reportReleaseFailure(trigger, versionOutput, err);
    }
    throw err;
  }
  success('Publish complete');

  if (!options.dryRun) {
    await resolveFailureReport(trigger, versionOutput);
    const branch = publishOutput?.git.branch;
    if (branch) {
      await markFeederPreviewsStale({ ciConfig: config.ci, branch });
    }
  }
  return { versionOutput, ...notes, publishOutput };
}
