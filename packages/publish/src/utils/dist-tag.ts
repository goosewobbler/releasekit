import { isPrerelease, prereleaseIdOf } from '@releasekit/core';

export function getDistTag(version: string, defaultTag = 'latest'): string {
  if (isPrerelease(version)) {
    return prereleaseIdOf(version) ?? 'next';
  }
  return defaultTag;
}
