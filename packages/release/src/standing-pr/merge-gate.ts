import { formatDuration, parseDuration } from '../duration.js';
import { publishableUpdates } from '../version-display.js';
import type { StandingPRManifest } from './standing-pr.js';

export interface MergeGate {
  state: 'success' | 'pending';
  description: string;
  /** Set when `minAge` isn't a duration, which leaves that gate inactive. */
  warning?: string;
}

export interface MergeGateInput {
  /** The standing PR's conflicting release labels. */
  conflicts: readonly string[];
  manifest: Pick<StandingPRManifest, 'versionOutput' | 'deselected' | 'graduationHolds' | 'firstUpdatedAt'>;
  minAge: string | undefined;
  now: number;
}

function nothingToReleaseHold(manifest: MergeGateInput['manifest']): string {
  if (manifest.versionOutput.strategy === 'sync') {
    return 'Nothing to release: tick "graduate to stable" to graduate the prerelease';
  }
  // Only a queued change can be held back.
  if (manifest.deselected?.length) {
    return 'Nothing ticked to release: re-tick a package to release it';
  }
  return 'Nothing to release: tick a graduation row to ship its stable version';
}

export function mergeGate({ conflicts, manifest, minAge, now }: MergeGateInput): MergeGate {
  const holds = [...conflicts, ...(manifest.graduationHolds ?? [])];
  if (publishableUpdates(manifest.versionOutput).length === 0) {
    holds.push(nothingToReleaseHold(manifest));
  }
  if (holds.length > 0) {
    return { state: 'pending', description: holds.join('; ') };
  }

  const ready: MergeGate = { state: 'success', description: 'Ready to merge' };
  if (minAge === undefined) {
    return ready;
  }
  const minAgeMs = parseDuration(minAge);
  if (minAgeMs === null) {
    return {
      ...ready,
      warning: `ci.standingPr.minAge value "${minAge}" is not a valid duration (e.g. "6h", "30m", "1d") — gate is inactive`,
    };
  }
  // A v1 manifest has no firstUpdatedAt, and its createdAt is the latest update, not the first.
  if (!manifest.firstUpdatedAt) {
    return ready;
  }
  const ageMs = now - new Date(manifest.firstUpdatedAt).getTime();
  return ageMs < minAgeMs
    ? { state: 'pending', description: `Waiting ${formatDuration(minAgeMs - ageMs)} for minAge` }
    : ready;
}
