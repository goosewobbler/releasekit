import semver from 'semver';
import type { ReleaseChannel } from './types.js';

export type ReleaseType = semver.ReleaseType;

// Bounded quantifiers (not `\d+`) so a long digit run in uncontrolled input, such as a tag, can't trigger polynomial
// backtracking (CodeQL js/polynomial-redos). Real versions never approach the bounds.
export const VERSION_PATTERN = '\\d{1,16}\\.\\d{1,16}\\.\\d{1,16}(?:-[0-9A-Za-z.-]{1,256})?';

const VERSION_IN_TEXT = new RegExp(VERSION_PATTERN);
const LEADING_VERSION = new RegExp(`^v?${VERSION_PATTERN}`);
const TRAILING_VERSION = new RegExp(`(${VERSION_PATTERN}(?:\\+[0-9A-Za-z.-]{1,256})?)$`);

/** Accepts a `v` prefix and build metadata, which the canonical form drops. */
export function normalizeVersion(version: string): string | null {
  return semver.valid(version);
}

export function isValidVersion(version: string): boolean {
  return normalizeVersion(version) !== null;
}

/** A version as written in a manifest: no prefix, though build metadata is kept. */
export function isBareVersion(version: string): boolean {
  return isValidVersion(version) && /^\d/.test(version);
}

export function isPrerelease(version: string): boolean {
  return semver.prerelease(version) !== null;
}

export function isStableVersion(version: string): boolean {
  return isValidVersion(version) && !isPrerelease(version);
}

export function deriveReleaseChannel(version: string): ReleaseChannel {
  return isPrerelease(version) ? 'prerelease' : 'stable';
}

/** The leading identifier when it's a word: `next` for `1.0.0-next.3`, none for `1.0.0-0`. */
export function prereleaseIdOf(version: string): string | undefined {
  const identifier = semver.prerelease(version)?.[0];
  return typeof identifier === 'string' ? identifier : undefined;
}

export function parseVersion(version: string): { major: number; minor: number; patch: number } | null {
  const parsed = semver.parse(version);
  return parsed && { major: parsed.major, minor: parsed.minor, patch: parsed.patch };
}

/** `1.2.0` for `1.2.0-next.3`. */
export function stableBase(version: string): string | null {
  const parsed = parseVersion(version);
  return parsed && `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

// The comparisons throw on an invalid version.
export function compareVersions(a: string, b: string): number {
  return semver.compare(a, b);
}

export function versionGt(a: string, b: string): boolean {
  return semver.gt(a, b);
}

export function versionLt(a: string, b: string): boolean {
  return semver.lt(a, b);
}

export function incrementVersion(version: string, type: ReleaseType, identifier?: string): string | null {
  return semver.inc(version, type, undefined, identifier);
}

export function versionDiff(from: string, to: string): ReleaseType | null {
  return semver.diff(from, to);
}

export function satisfiesRange(version: string, range: string): boolean {
  return semver.satisfies(version, range);
}

/** The first version in a tag, such as `1.2.0` in `pkg@v1.2.0`. */
export function versionFromTag(tag: string): string | null {
  const found = tag.match(VERSION_IN_TEXT)?.[0];
  return found !== undefined && isValidVersion(found) ? found : null;
}

export function isStableTag(tag: string): boolean {
  const found = tag.match(VERSION_IN_TEXT)?.[0];
  return found !== undefined && !isPrerelease(found);
}

/** End-anchored, with build metadata, so `package2@v1.0.0` gives `1.0.0`, not `2.0.0`. */
export function trailingVersion(text: string): string | undefined {
  return text.match(TRAILING_VERSION)?.[1];
}

export function startsWithVersion(text: string): boolean {
  return LEADING_VERSION.test(text);
}

export function containsVersion(text: string): boolean {
  return VERSION_IN_TEXT.test(text);
}
