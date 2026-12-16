import { incrementVersion, isPrerelease, type ReleaseType, stableBase } from '@releasekit/core';
import { log } from './logging.js';

export const STANDARD_BUMP_TYPES = ['major', 'minor', 'patch'] as const;

export function normalizePrereleaseIdentifier(
  prereleaseIdentifier?: string | boolean,
  config?: { prereleaseIdentifier?: string },
): string | undefined {
  if (prereleaseIdentifier === true) {
    return config?.prereleaseIdentifier || 'next';
  }

  if (typeof prereleaseIdentifier === 'string') {
    return prereleaseIdentifier;
  }

  return undefined;
}

export function bumpVersion(currentVersion: string, bumpType: ReleaseType, prereleaseIdentifier?: string): string {
  // A standard bump type ignores the identifier, so a stable base needs the pre* variant.
  if (
    prereleaseIdentifier &&
    STANDARD_BUMP_TYPES.includes(bumpType as 'major' | 'minor' | 'patch') &&
    !isPrerelease(currentVersion)
  ) {
    const preBumpType = `pre${bumpType}` as ReleaseType;
    log(`Creating prerelease version with identifier '${prereleaseIdentifier}' using ${preBumpType}`, 'debug');
    return incrementVersion(currentVersion, preBumpType, prereleaseIdentifier) || '';
  }

  if (isPrerelease(currentVersion) && STANDARD_BUMP_TYPES.includes(bumpType as 'major' | 'minor' | 'patch')) {
    const base = stableBase(currentVersion);
    if (!base) {
      return incrementVersion(currentVersion, bumpType) || '';
    }

    // An explicit prerelease increments the counter (x.y.z-next.n -> x.y.z-next.n+1) rather than graduating.
    if (prereleaseIdentifier) {
      log(`Incrementing prerelease for ${currentVersion} using 'prerelease'`, 'debug');
      return incrementVersion(currentVersion, 'prerelease', prereleaseIdentifier) || '';
    }

    log(`Stripping prerelease base ${currentVersion} -> ${base} before applying ${bumpType} bump`, 'debug');
    return incrementVersion(base, bumpType) || '';
  }

  return incrementVersion(currentVersion, bumpType, prereleaseIdentifier) || '';
}
