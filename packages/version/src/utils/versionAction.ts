/**
 * Observability only - never changes which version is resolved. Explains in the human summary and
 * `--json` why a version resolved as it did.
 */

import { isPrerelease, isStableVersion, normalizeVersion, stableBase, type VersionAction } from '@releasekit/core';
import type { CurrentVersion } from '../types.js';

export type { VersionAction };

export interface VersionActionResult {
  action: VersionAction;
  reason: string;
}

export interface VersionActionInput {
  /** The package's version before this release, and whether it has a recorded release. */
  current: CurrentVersion;
  nextVersion: string;
}

/** Any parse failure falls back to `bumped` rather than throwing, so this can never abort a version run. */
export function resolveVersionAction({ current, nextVersion }: VersionActionInput): VersionActionResult {
  if (!current.recorded || current.inherited) {
    return { action: 'first-release', reason: 'First release (no recorded release).' };
  }
  const prev = normalizeVersion(current.version);
  if (
    prev &&
    isPrerelease(prev) &&
    isStableVersion(nextVersion) &&
    stableBase(prev) === normalizeVersion(nextVersion)
  ) {
    return { action: 'graduated', reason: `Graduated ${prev} → ${nextVersion} (bump ignored).` };
  }
  return { action: 'bumped', reason: `Bumped to ${nextVersion}.` };
}
