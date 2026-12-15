import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  containsVersion,
  deriveReleaseChannel,
  incrementVersion,
  isBareVersion,
  isPrerelease,
  isStableTag,
  isStableVersion,
  isValidVersion,
  normalizeVersion,
  parseVersion,
  prereleaseIdOf,
  satisfiesRange,
  stableBase,
  startsWithVersion,
  trailingVersion,
  versionDiff,
  versionFromTag,
  versionGt,
  versionLt,
} from '../../src/version.js';

describe('normalizeVersion', () => {
  it('should drop a v prefix and build metadata', () => {
    expect(normalizeVersion('v1.2.3')).toBe('1.2.3');
    expect(normalizeVersion('1.2.3-next.1+build.5')).toBe('1.2.3-next.1');
  });

  it('should return null for an invalid version', () => {
    expect(normalizeVersion('1.2')).toBeNull();
    expect(normalizeVersion('latest')).toBeNull();
  });
});

describe('isValidVersion', () => {
  it('should accept prefixed and bare versions and reject partial ones', () => {
    expect(isValidVersion('1.2.3')).toBe(true);
    expect(isValidVersion('v1.2.3-beta.0')).toBe(true);
    expect(isValidVersion('1.2')).toBe(false);
    expect(isValidVersion('')).toBe(false);
  });
});

describe('isBareVersion', () => {
  it('should accept a manifest version, build metadata included', () => {
    expect(isBareVersion('1.2.3')).toBe(true);
    expect(isBareVersion('1.2.3+build.5')).toBe(true);
  });

  it('should reject a prefixed or invalid version', () => {
    expect(isBareVersion('v1.2.3')).toBe(false);
    expect(isBareVersion('1.2')).toBe(false);
  });
});

describe('isStableVersion', () => {
  it('should accept only a valid version without a prerelease', () => {
    expect(isStableVersion('1.2.3')).toBe(true);
    expect(isStableVersion('1.2.3-next.0')).toBe(false);
    expect(isStableVersion('not-a-version')).toBe(false);
  });
});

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

describe('prereleaseIdOf', () => {
  it('should return the leading word identifier', () => {
    expect(prereleaseIdOf('1.0.0-next.3')).toBe('next');
    expect(prereleaseIdOf('2.0.0-beta')).toBe('beta');
  });

  it('should return undefined for a numeric identifier or a stable version', () => {
    expect(prereleaseIdOf('1.0.0-0')).toBeUndefined();
    expect(prereleaseIdOf('1.0.0')).toBeUndefined();
  });
});

describe('parseVersion', () => {
  it('should return the numeric parts', () => {
    expect(parseVersion('1.2.3-next.0')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseVersion('v10.0.1')).toEqual({ major: 10, minor: 0, patch: 1 });
  });

  it('should return null for an invalid version', () => {
    expect(parseVersion('1.2')).toBeNull();
  });
});

describe('stableBase', () => {
  it('should strip the prerelease and build metadata', () => {
    expect(stableBase('1.2.0-next.3')).toBe('1.2.0');
    expect(stableBase('1.2.0+build.5')).toBe('1.2.0');
    expect(stableBase('1.2.0')).toBe('1.2.0');
  });

  it('should return null for an invalid version', () => {
    expect(stableBase('next')).toBeNull();
  });
});

describe('version comparison', () => {
  it('should order a prerelease before its stable release', () => {
    expect(compareVersions('1.0.0-next.1', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
  });

  it('should answer greater-than and less-than', () => {
    expect(versionGt('2.0.0', '1.9.9')).toBe(true);
    expect(versionGt('1.0.0-next.0', '1.0.0')).toBe(false);
    expect(versionLt('1.0.0-next.0', '1.0.0-next.1')).toBe(true);
    expect(versionLt('1.0.0', '1.0.0')).toBe(false);
  });

  it('should throw on an invalid version', () => {
    expect(() => compareVersions('latest', '1.0.0')).toThrow();
    expect(() => versionGt('1.0.0', 'latest')).toThrow();
    expect(() => versionLt('latest', '1.0.0')).toThrow();
  });
});

describe('incrementVersion', () => {
  it('should bump by release type', () => {
    expect(incrementVersion('1.2.3', 'patch')).toBe('1.2.4');
    expect(incrementVersion('1.2.3', 'minor')).toBe('1.3.0');
    expect(incrementVersion('1.2.3', 'major')).toBe('2.0.0');
  });

  it('should apply the prerelease identifier', () => {
    expect(incrementVersion('1.2.3', 'preminor', 'next')).toBe('1.3.0-next.0');
    expect(incrementVersion('1.3.0-next.0', 'prerelease', 'next')).toBe('1.3.0-next.1');
  });

  it('should return null for an invalid version', () => {
    expect(incrementVersion('latest', 'patch')).toBeNull();
  });
});

describe('versionDiff', () => {
  it('should name the largest changed part', () => {
    expect(versionDiff('1.2.3', '2.0.0')).toBe('major');
    expect(versionDiff('1.2.3', '1.3.0')).toBe('minor');
    expect(versionDiff('1.2.3', '1.3.0-next.0')).toBe('preminor');
  });

  it('should return null for equal versions', () => {
    expect(versionDiff('1.2.3', '1.2.3')).toBeNull();
  });
});

describe('satisfiesRange', () => {
  it('should match a version against a range', () => {
    expect(satisfiesRange('1.4.0', '^1.2.0')).toBe(true);
    expect(satisfiesRange('2.0.0', '^1.2.0')).toBe(false);
  });

  it('should leave a prerelease outside a stable range', () => {
    expect(satisfiesRange('1.5.0-next.0', '^1.2.0')).toBe(false);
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

  it('should return null when the matched text is not valid semver', () => {
    expect(versionFromTag('v01.2.3')).toBeNull();
  });
});

describe('isStableTag', () => {
  it('should accept a tag carrying a stable version', () => {
    expect(isStableTag('pkg@v1.2.0')).toBe(true);
  });

  it('should reject a prerelease tag and a tag with no version', () => {
    expect(isStableTag('pkg@v1.2.0-next.0')).toBe(false);
    expect(isStableTag('latest')).toBe(false);
  });
});

describe('trailingVersion', () => {
  it('should take the version at the end of the text', () => {
    expect(trailingVersion('package2@v1.0.0')).toBe('1.0.0');
    expect(trailingVersion('pkg-v1.2.0-next.1')).toBe('1.2.0-next.1');
  });

  it('should keep build metadata', () => {
    expect(trailingVersion('crate@v1.2.0+build.5')).toBe('1.2.0+build.5');
  });

  it('should return undefined when the text does not end in a version', () => {
    expect(trailingVersion('v1.2.0 notes')).toBeUndefined();
  });
});

describe('startsWithVersion', () => {
  it('should accept a leading version with or without a v prefix', () => {
    expect(startsWithVersion('1.2.0 (2026-01-01)')).toBe(true);
    expect(startsWithVersion('v1.2.0-next.0')).toBe(true);
  });

  it('should reject text where the version is not first', () => {
    expect(startsWithVersion('Release 1.2.0')).toBe(false);
  });
});

describe('containsVersion', () => {
  it('should find a version anywhere in the text', () => {
    expect(containsVersion('Release 1.2.0 is out')).toBe(true);
    expect(containsVersion('No version here')).toBe(false);
  });
});
