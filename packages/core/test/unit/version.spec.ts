import { describe, expect, it } from 'vitest';
import { deriveReleaseChannel, isPrerelease, versionFromTag } from '../../src/version.js';

describe('deriveReleaseChannel', () => {
  it('should classify clean semver as the stable channel', () => {
    expect(deriveReleaseChannel('1.0.0')).toBe('stable');
    expect(deriveReleaseChannel('10.2.0')).toBe('stable');
    expect(deriveReleaseChannel('0.1.0')).toBe('stable');
  });

  it('should classify a prerelease version as the prerelease channel', () => {
    expect(deriveReleaseChannel('1.0.0-next.1')).toBe('prerelease');
    expect(deriveReleaseChannel('2.0.0-beta.0')).toBe('prerelease');
    expect(deriveReleaseChannel('1.0.0-0')).toBe('prerelease');
  });

  it('should ignore build metadata when deriving the channel', () => {
    expect(deriveReleaseChannel('1.0.0+build.5')).toBe('stable');
    expect(deriveReleaseChannel('1.0.0-next.1+build.5')).toBe('prerelease');
  });
});

describe('isPrerelease', () => {
  it('should return false for stable versions', () => {
    expect(isPrerelease('1.0.0')).toBe(false);
    expect(isPrerelease('0.1.0')).toBe(false);
    expect(isPrerelease('10.20.30')).toBe(false);
  });

  it('should return true for pre-release versions', () => {
    expect(isPrerelease('1.0.0-next.1')).toBe(true);
    expect(isPrerelease('1.0.0-beta.2')).toBe(true);
    expect(isPrerelease('1.0.0-rc.1')).toBe(true);
    expect(isPrerelease('1.0.0-alpha.0')).toBe(true);
  });
});

describe('versionFromTag', () => {
  it('should extract the semver from common tag shapes', () => {
    expect(versionFromTag('pkg@v1.2.0')).toBe('1.2.0');
    expect(versionFromTag('v1.2.0-next.0')).toBe('1.2.0-next.0');
    expect(versionFromTag('scope-pkg-v2.0.0')).toBe('2.0.0');
    expect(versionFromTag('1.0.0')).toBe('1.0.0');
  });

  it('should return null for tags without a semver', () => {
    expect(versionFromTag('latest')).toBeNull();
    expect(versionFromTag('release-candidate')).toBeNull();
  });
});
