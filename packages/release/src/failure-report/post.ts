import * as fs from 'node:fs';
import type { VersionOutput } from '@releasekit/core';
import { info, warn } from '@releasekit/core';
import { type Forge, type ForgeComment, isBotComment } from '@releasekit/forge';
import { BasePublishError, type PipelineError, PublishErrorCode } from '@releasekit/publish';
import { postOrUpdateComment } from '../github.js';
import { findTrustedComment, type TrustedCommentLookup } from '../trusted-comment.js';
import {
  FAILURE_MARKER,
  type FailureReportMode,
  parseFailureReportData,
  parseFailureReportStatus,
  type RefusalReportInput,
  renderFailureReport,
  renderRefusalReport,
  renderResolvedReport,
} from './failure-report.js';

export interface PostFailureReportContext {
  forge: Forge;
  mode: FailureReportMode;
  /** Omitted with no PR (manual dispatch): the report goes to the step summary. */
  prNumber?: number;
  standingPrNumber?: number;
  retryLabelAvailable?: boolean;
}

/** A release tag already on the remote at another commit: a retry fails the same way. */
function isTagCollision(err: PipelineError): boolean {
  return err.cause instanceof BasePublishError && err.cause.code === PublishErrorCode.GIT_TAG_EXISTS;
}

export async function postFailureReport(
  ctx: PostFailureReportContext,
  versionOutput: VersionOutput,
  error: PipelineError,
): Promise<void> {
  const body = renderFailureReport({
    versionOutput,
    publishOutput: error.partialOutput,
    failedStage: error.failedStage,
    errorMessage: error.message,
    recovery: {
      mode: ctx.mode,
      standingPrNumber: ctx.standingPrNumber,
      retryLabelAvailable: ctx.retryLabelAvailable,
      alreadyReleased: isTagCollision(error),
    },
  });

  if (ctx.prNumber === undefined) {
    writeStepSummary(body);
    return;
  }

  try {
    await postOrUpdateComment(ctx.forge, ctx.prNumber, body, FAILURE_MARKER);
    info(`Posted publish-failure report on PR #${ctx.prNumber}`);
  } catch (err) {
    warn(`Failed to post publish-failure report: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Finds a report only on the standing PR or a draft issue: a direct release's report sits on a PR a human opened, so
 * the opener can't vouch for it.
 */
function findFailureReport(forge: Forge, prNumber: number): Promise<TrustedCommentLookup> {
  return findTrustedComment(forge, prNumber, FAILURE_MARKER, 'publish-failure report');
}

export async function postRefusalReport(forge: Forge, input: RefusalReportInput): Promise<void> {
  try {
    // A report from an earlier publish attempt holds the real ledger, which a refused retry must not replace.
    const { comment: existing } = await findFailureReport(forge, input.prNumber);
    if (existing && !parseFailureReportData(existing.body)?.refused) {
      warn(`Kept the publish-failure report from an earlier attempt on PR #${input.prNumber}`);
      return;
    }
    await postOrUpdateComment(forge, input.prNumber, renderRefusalReport(input), FAILURE_MARKER);
    info(`Posted publish-refusal report on PR #${input.prNumber}`);
  } catch (err) {
    warn(`Failed to post publish-refusal report: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function resolveFailureReportIfPresent(
  forge: Forge,
  prNumber: number,
  versionOutput: VersionOutput,
): Promise<void> {
  try {
    const existing = await forge.findComment(prNumber, FAILURE_MARKER);
    if (existing === null || !isBotComment(existing)) {
      return;
    }
    await postOrUpdateComment(forge, prNumber, renderResolvedReport(versionOutput), FAILURE_MARKER);
    info(`Marked publish-failure report on PR #${prNumber} as resolved`);
  } catch (err) {
    warn(`Failed to resolve publish-failure report: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function writeStepSummary(body: string): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    warn('No PR context and no $GITHUB_STEP_SUMMARY — publish-failure report not surfaced');
    return;
  }
  try {
    fs.appendFileSync(summaryPath, `${body}\n`);
    info('Wrote publish-failure report to the workflow step summary');
  } catch (err) {
    warn(`Failed to write step summary: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface UnresolvedFailure {
  previousLabel: string;
  published: number;
  total: number;
  refused?: boolean;
  retryable?: boolean;
  unpublished?: string[];
  prNumber: number;
}

export async function detectUnresolvedFailure(forge: Forge, prNumber: number): Promise<UnresolvedFailure | null> {
  let comment: ForgeComment | null;
  try {
    ({ comment } = await findFailureReport(forge, prNumber));
  } catch {
    return null;
  }

  if (!comment?.body) {
    return null;
  }
  const body = comment.body;
  if (parseFailureReportStatus(body) !== 'unresolved') {
    return null;
  }
  // A refused merge put nothing on the base branch, so it isn't an unfinished release.
  if (parseFailureReportData(body)?.phase === 'pre-merge') {
    return null;
  }

  return parseReportLedgerSummary(body, prNumber);
}

function parseReportLedgerSummary(body: string, prNumber: number): UnresolvedFailure | null {
  const data = parseFailureReportData(body);
  if (!data) {
    return null;
  }
  return {
    previousLabel: data.label,
    published: data.published,
    total: data.total,
    refused: data.refused,
    retryable: data.retryable,
    ...(data.unpublished ? { unpublished: data.unpublished } : {}),
    prNumber,
  };
}
