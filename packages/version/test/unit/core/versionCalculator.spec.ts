import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ReleaseType } from 'semver';
import semver from 'semver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommitRange } from '../../../src/changelog/commitParser.js';
import * as presets from '../../../src/core/presets.js';
import { calculateVersion } from '../../../src/core/versionCalculator.js';
import type { Config, CurrentVersion, VersionOptions } from '../../../src/types.js';
import * as logging from '../../../src/utils/logging.js';
import * as versionUtils from '../../../src/utils/versionUtils.js';
import { rangeOf } from '../../utils/commitRange.js';

vi.mock('../../../src/utils/logging.js');
vi.mock('../../../src/utils/versionUtils.js');

vi.mock('node:fs');
vi.mock('node:path');
vi.mock('semver');

const released = (version: string): CurrentVersion => ({ version, recorded: true });
const recommendBump = vi.fn<presets.ReleasePreset['recommendBump']>();

type CalcOptions = Omit<VersionOptions, 'commits'> & { commits?: CommitRange };
const calc = (config: Config, options: CalcOptions) =>
  calculateVersion(config, {
    ...options,
    commits: async () => options.commits ?? rangeOf([{ type: 'fixed', description: 'x' }]),
  });
const firstRelease = (version: string): CurrentVersion => ({ version, recorded: false });

describe('Version Calculator', () => {
  const defaultConfig: Partial<Config> = {
    preset: 'angular',
    versionPrefix: 'v',
    tagTemplate: '${' + 'prefix}${' + 'version}',
  };

  beforeEach(() => {
    vi.resetAllMocks();

    vi.spyOn(semver, 'prerelease').mockReturnValue(null);

    vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockImplementation((val) => {
      if (val === true) {
        return 'next';
      }
      return val as string;
    });

    vi.spyOn(versionUtils, 'bumpVersion').mockImplementation((version, releaseType, identifier) => {
      if (version === '1.0.0' && releaseType === 'minor' && !identifier) {
        return '1.1.0';
      }
      if (version === '1.0.0-next.0' && releaseType === 'major' && !identifier) {
        return '2.0.0';
      }
      if (version === '1.0.0-beta.1' && releaseType === 'minor' && !identifier) {
        return '1.1.0';
      }
      if (version === '1.0.0-alpha.2' && releaseType === 'patch' && !identifier) {
        return '1.0.1';
      }
      if (version === '1.0.0' && releaseType === 'prerelease' && identifier === 'alpha') {
        return '1.0.0-alpha.1';
      }
      if (version === '1.3.0' && releaseType === 'major' && identifier === 'next') {
        return '2.0.0-next.0';
      }
      if (version === '1.3.0' && releaseType === 'minor' && identifier === 'next') {
        return '1.4.0-next.0';
      }
      if (version === '1.3.1' && releaseType === 'patch' && identifier === 'next') {
        return '1.3.2-next.0';
      }
      if (version === '1.0.0-beta.1' && releaseType === 'major' && !identifier) {
        return '2.0.0';
      }
      if (version === '1.0.0-test' && releaseType === 'minor' && !identifier) {
        return '1.1.0';
      }
      if (version === '1.0.0' && releaseType === 'patch' && !identifier) {
        return '1.0.1';
      }

      if (version === '1.0.0' && releaseType === 'minor' && identifier === undefined) {
        return '1.1.0';
      }
      if (version === '1.0.0' && releaseType === 'patch' && identifier === undefined) {
        return '1.0.1';
      }

      if (version === '0.0.0' && releaseType === 'minor') {
        return '0.1.0';
      }
      if (version === '2.0.0' && releaseType === 'minor' && !identifier) {
        return '2.1.0';
      }

      if (version === '1.0.0' && releaseType === 'patch' && identifier === undefined) {
        return '1.0.1';
      }
      if (version === '0.0.0' && releaseType === 'patch') {
        return '0.0.1';
      }

      if (version === '1.3.0' && releaseType === 'premajor' && identifier === 'next') {
        return '2.0.0-next.0';
      }

      if (version === '1.1.0' && releaseType === 'patch' && !identifier) {
        return '1.1.1';
      }
      if (version === '1.2.0' && releaseType === 'patch' && !identifier) {
        return '1.2.1';
      }

      const semverResult = semver.inc(version, 'patch');
      return semverResult || '1.0.1';
    });

    vi.spyOn(semver, 'inc').mockImplementation((version, releaseType, identifier) => {
      if (!version) {
        return null;
      }

      const versionStr = typeof version === 'string' ? version : (version as { version?: string })?.version || '0.0.0';

      const parts = versionStr.split('.');

      if (releaseType === 'major') {
        return `${Number(parts[0]) + 1}.0.0`;
      }
      if (releaseType === 'minor') {
        return `${parts[0]}.${Number(parts[1]) + 1}.0`;
      }
      if (releaseType === 'patch') {
        if (versionStr.includes('-')) {
          const baseVersion = versionStr.split('-')[0];
          const baseParts = baseVersion.split('.');
          return `${baseParts[0]}.${baseParts[1]}.${Number.parseInt(baseParts[2], 10) + 1}`;
        }
        return `${parts[0]}.${parts[1]}.${Number.parseInt(parts[2], 10) + 1}`;
      }

      if (releaseType === 'premajor' && versionStr === '1.3.0' && identifier === 'next') {
        return '2.0.0-next.0';
      }

      if (identifier) {
        return `${versionStr}-${identifier}.1`;
      }

      return `${versionStr}-${releaseType}`;
    });

    vi.spyOn(semver, 'parse').mockImplementation((version) => {
      if (!version) {
        return null;
      }

      if (version === '1.0.0-next.0') {
        return {
          major: 1,
          minor: 0,
          patch: 0,
          prerelease: ['next', 0],
        } as unknown as semver.SemVer;
      }
      if (version === '1.0.0-beta.1') {
        return {
          major: 1,
          minor: 0,
          patch: 0,
          prerelease: ['beta', 1],
        } as unknown as semver.SemVer;
      }
      if (version === '1.0.0-alpha.2') {
        return {
          major: 1,
          minor: 0,
          patch: 0,
          prerelease: ['alpha', 2],
        } as unknown as semver.SemVer;
      }
      if (version === '1.0.0-test') {
        return { major: 1, minor: 0, patch: 0, prerelease: ['test'] } as unknown as semver.SemVer;
      }

      const versionString = version.toString();
      const parts = versionString.split('-')[0].split('.');
      return {
        major: Number.parseInt(parts[0], 10),
        minor: Number.parseInt(parts[1], 10),
        patch: Number.parseInt(parts[2], 10),
      } as unknown as semver.SemVer;
    });

    recommendBump.mockReturnValue('patch');
    vi.spyOn(presets, 'createPreset').mockReturnValue({ parser: {}, recommendBump });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('First release (no prior tag)', () => {
    it('should apply bump to initial version when no tag exists', async () => {
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('0.2.0');

      const options: CalcOptions = {
        latestTag: '',
        type: 'minor',
        versionPrefix: 'v',
        current: firstRelease('0.1.0'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('0.1.0', 'minor', undefined);
      expect(version).toBe('0.2.0');
    });

    it('should graduate a prerelease manifest version to stable when --stable is passed', async () => {
      vi.spyOn(semver, 'prerelease').mockReturnValue(['next', 0]);
      vi.spyOn(semver, 'parse').mockReturnValue({
        major: 0,
        minor: 1,
        patch: 0,
        prerelease: ['next', 0],
      } as unknown as semver.SemVer);

      const config = { ...defaultConfig, stableOnly: true, type: 'minor' as const };
      const options: CalcOptions = {
        latestTag: '',
        hasRealTag: false,
        type: 'minor',
        versionPrefix: 'v',
        path: '/repo/packages/pkg',
        name: 'my-pkg',
        current: firstRelease('0.1.0-next.0'),
      };

      const version = await calc(config as Config, options);

      expect(version).toBe('0.1.0');
    });

    it('should normalize prerelease identifier on first release when manifest has different identifier', async () => {
      vi.spyOn(semver, 'prerelease').mockReturnValue(['rc', 0]);
      vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockReturnValue('next');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0-next.0');

      const config = {
        ...defaultConfig,
        type: 'major' as const,
        isPrerelease: true,
        prereleaseIdentifier: 'next',
      };
      const options: CalcOptions = {
        latestTag: '',
        hasRealTag: false,
        type: 'major',
        versionPrefix: 'v',
        path: '/repo/crates/pkg',
        name: 'my-crate',
        current: firstRelease('1.0.0-rc.0'),
      };

      const version = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-rc.0', 'major', 'next');
      expect(version).toBe('1.0.0-next.0');
    });

    it('should apply major bump with prerelease identifier on first release from stable manifest', async () => {
      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockReturnValue('next');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0-next.0');

      const config = {
        ...defaultConfig,
        type: 'major' as const,
        isPrerelease: true,
        prereleaseIdentifier: 'next',
      };
      const options: CalcOptions = {
        latestTag: '',
        hasRealTag: false,
        type: 'major',
        versionPrefix: 'v',
        path: '/repo/packages/pkg',
        name: 'my-pkg',
        current: firstRelease('0.0.0'),
      };

      const version = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('0.0.0', 'major', 'next');
      expect(version).toBe('1.0.0-next.0');
    });

    // A stable manifest on a first release with --stable applies the bump (1.0.0 → 2.0.0) rather than graduating.
    // The guard makes the overshoot visible/escapable without changing the resolved version.
    function stableFirstReleaseMocks() {
      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0');
    }
    const stableFirstReleaseOptions: VersionOptions = {
      latestTag: '',
      hasRealTag: false,
      type: 'major',
      versionPrefix: 'v',
      path: '/repo/packages/pkg',
      name: 'my-pkg',
      current: firstRelease('1.0.0'),
    };

    it('should warn but still apply the bump on a first-release stable manifest', async () => {
      stableFirstReleaseMocks();
      const config = { ...defaultConfig, stableOnly: true, type: 'major' as const };
      const version = await calc(config as Config, stableFirstReleaseOptions);
      expect(version).toBe('2.0.0');
      expect(logging.log).toHaveBeenCalledWith(expect.stringContaining('will publish 2.0.0, not 1.0.0'), 'warning');
    });

    it('should abort a first-release stable-manifest bump under mismatchStrategy "error"', async () => {
      stableFirstReleaseMocks();
      const config = { ...defaultConfig, stableOnly: true, type: 'major' as const, mismatchStrategy: 'error' as const };
      await expect(calc(config as Config, stableFirstReleaseOptions)).rejects.toThrow(
        /First-release version overshoot/,
      );
    });

    it('should apply the bump silently when allowFirstBump acknowledges it', async () => {
      stableFirstReleaseMocks();
      const config = { ...defaultConfig, stableOnly: true, type: 'major' as const, allowFirstBump: true };
      const version = await calc(config as Config, stableFirstReleaseOptions);
      expect(version).toBe('2.0.0');
      expect(logging.log).not.toHaveBeenCalledWith(expect.stringContaining('will publish 2.0.0, not 1.0.0'), 'warning');
    });

    it('should apply the bump silently under mismatchStrategy "ignore"', async () => {
      stableFirstReleaseMocks();
      const config = {
        ...defaultConfig,
        stableOnly: true,
        type: 'major' as const,
        mismatchStrategy: 'ignore' as const,
      };
      const version = await calc(config as Config, stableFirstReleaseOptions);
      expect(version).toBe('2.0.0');
      expect(logging.log).not.toHaveBeenCalledWith(expect.stringContaining('will publish 2.0.0, not 1.0.0'), 'warning');
    });
  });

  describe('Specified version type (explicit bump)', () => {
    it('should increment version based on specified type', async () => {
      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        type: 'minor',
        versionPrefix: 'v',
        current: released('1.0.0'),
      };

      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.1.0');

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'minor', undefined);
      expect(version).toBe('1.1.0');
    });

    it('should automatically clean prerelease identifiers when using major bump', async () => {
      vi.resetAllMocks();

      vi.spyOn(semver, 'prerelease').mockReturnValue(['next', 0]);
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0');

      const options: CalcOptions = {
        latestTag: 'v1.0.0-next.0',
        type: 'major',
        versionPrefix: 'v',
        current: released('1.0.0-next.0'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-next.0', 'major', undefined);
      expect(version).toBe('2.0.0');
    });

    it('should automatically clean prerelease identifiers when using minor bump', async () => {
      vi.resetAllMocks();

      vi.spyOn(semver, 'prerelease').mockReturnValue(['beta', 1]);
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.1.0');

      const options: CalcOptions = {
        latestTag: 'v1.0.0-beta.1',
        type: 'minor',
        versionPrefix: 'v',
        current: released('1.0.0-beta.1'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-beta.1', 'minor', undefined);
      expect(version).toBe('1.1.0');
    });

    it('should automatically clean prerelease identifiers when using patch bump', async () => {
      vi.resetAllMocks();

      vi.spyOn(semver, 'prerelease').mockReturnValue(['alpha', 2]);
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.1');

      const options: CalcOptions = {
        latestTag: 'v1.0.0-alpha.2',
        type: 'patch',
        versionPrefix: 'v',
        current: released('1.0.0-alpha.2'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-alpha.2', 'patch', undefined);
      expect(version).toBe('1.0.1');
    });

    it('should still use prerelease identifiers when using prerelease bump types', async () => {
      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        type: 'prerelease',
        versionPrefix: 'v',
        prereleaseIdentifier: 'alpha',
        current: released('1.0.0'),
      };

      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0-alpha.1');

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'prerelease', 'alpha');
      expect(version).toBe('1.0.0-alpha.1');
    });

    it('should handle premajor bump type correctly', async () => {
      const options: CalcOptions = {
        latestTag: 'v1.3.0',
        type: 'premajor',
        versionPrefix: 'v',
        prereleaseIdentifier: 'next',
        current: released('1.3.0'),
      };

      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0-next.0');

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.3.0', 'premajor', 'next');
      expect(version).toBe('2.0.0-next.0');
    });

    it('should create prerelease version when using major bump with prerelease flag', async () => {
      const config = {
        ...defaultConfig,
        type: 'major',
        isPrerelease: true,
        prereleaseIdentifier: 'next',
      };

      const options: CalcOptions = {
        latestTag: 'v1.3.0',
        versionPrefix: 'v',
        current: released('1.3.0'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockReturnValue('next');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0-next.0');

      const version = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.3.0', 'major', 'next');
      expect(version).toBe('2.0.0-next.0');
    });

    it('should create prerelease version when using minor bump with prerelease flag', async () => {
      const config = {
        ...defaultConfig,
        type: 'minor',
        isPrerelease: true,
        prereleaseIdentifier: 'next',
      };

      const options: CalcOptions = {
        latestTag: 'v1.3.0',
        versionPrefix: 'v',
        current: released('1.3.0'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockReturnValue('next');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.4.0-next.0');

      const version = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.3.0', 'minor', 'next');
      expect(version).toBe('1.4.0-next.0');
    });

    it('should create prerelease version when using patch bump with prerelease flag', async () => {
      const config = {
        ...defaultConfig,
        type: 'patch',
        isPrerelease: true,
        prereleaseIdentifier: 'next',
      };

      const options: CalcOptions = {
        latestTag: 'v1.3.1',
        versionPrefix: 'v',
        current: released('1.3.1'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'normalizePrereleaseIdentifier').mockReturnValue('next');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.3.2-next.0');

      const version = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.3.1', 'patch', 'next');
      expect(version).toBe('1.3.2-next.0');
    });
  });

  describe('Conventional commits analysis', () => {
    it('should use conventional commits when no type or branch pattern matches', async () => {
      recommendBump.mockReturnValue('patch');
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.1');

      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        versionPrefix: 'v',
        current: released('1.0.0'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'patch', undefined);
      expect(version).toBe('1.0.1');
    });

    it('should return empty string if no commits since last tag', async () => {
      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        versionPrefix: 'v',
        current: released('1.0.0'),
        commits: { revisionRange: 'v1.0.0..HEAD', count: 0, commits: [] },
      };

      const version = await calc(defaultConfig as Config, options);

      expect(version).toBe('');
      expect(logging.log).toHaveBeenCalledWith(
        'No new commits found for project in v1.0.0..HEAD, skipping version bump',
        'info',
      );
    });

    it('should return empty string if conventional-commits finds no relevant commits', async () => {
      recommendBump.mockReturnValue(undefined);

      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        versionPrefix: 'v',
        current: released('1.0.0'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(version).toBe('');
      expect(logging.log).toHaveBeenCalledWith(expect.stringContaining('No relevant commits found'), 'info');
    });

    it('should return initial version if no tags exist and conventional-commits suggests a type', async () => {
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('0.0.1');

      const options: CalcOptions = {
        latestTag: '',
        versionPrefix: 'v',
        current: firstRelease('0.0.0'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(version).toBe('0.0.1');
    });
  });

  describe('Pre-1.0 breaking changes (zeroMajor)', () => {
    function setupInferred(releaseType: ReleaseType): void {
      recommendBump.mockReturnValue(releaseType as 'major' | 'minor' | 'patch');
    }

    it('should bump the 0.x minor for an inferred breaking change under the default (0.24.0 -> 0.25.0)', async () => {
      setupInferred('major');
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('0.25.0');

      const version = await calc(defaultConfig as Config, {
        latestTag: 'v0.24.0',
        versionPrefix: 'v',
        current: released('0.24.0'),
      });

      expect(bumpSpy).toHaveBeenCalledWith('0.24.0', 'minor', undefined);
      expect(version).toBe('0.25.0');
    });

    it('should bump to the next major for an inferred breaking change at/after 1.0.0 (1.2.0 -> 2.0.0)', async () => {
      setupInferred('major');
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0');

      const version = await calc(defaultConfig as Config, {
        latestTag: 'v1.2.0',
        versionPrefix: 'v',
        current: released('1.2.0'),
      });

      expect(bumpSpy).toHaveBeenCalledWith('1.2.0', 'major', undefined);
      expect(version).toBe('2.0.0');
    });

    it("should bump to 1.0.0 for an inferred breaking change pre-1.0 when zeroMajor is 'strict'", async () => {
      setupInferred('major');
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0');

      const config = { ...defaultConfig, zeroMajor: 'strict' } as Config;
      const version = await calc(config, {
        latestTag: 'v0.24.0',
        versionPrefix: 'v',
        current: released('0.24.0'),
      });

      // strict matches semantic-release: breaking -> major even pre-1.0.
      expect(bumpSpy).toHaveBeenCalledWith('0.24.0', 'major', undefined);
      expect(version).toBe('1.0.0');
    });

    it('should NOT downgrade an explicit major bump pre-1.0 (specifiedType: major on 0.24.0 -> 1.0.0)', async () => {
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0');

      const version = await calc(defaultConfig as Config, {
        latestTag: 'v0.24.0',
        type: 'major',
        versionPrefix: 'v',
        current: released('0.24.0'),
      });

      expect(bumpSpy).toHaveBeenCalledWith('0.24.0', 'major', undefined);
      expect(version).toBe('1.0.0');
    });

    it('should leave an inferred feat (minor) untouched pre-1.0 (0.24.0 -> 0.25.0, not 0.24.1)', async () => {
      setupInferred('minor');
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('0.25.0');

      const version = await calc(defaultConfig as Config, {
        latestTag: 'v0.24.0',
        versionPrefix: 'v',
        current: released('0.24.0'),
      });

      // Only the irreversible breaking->major (1.0.0) jump is corrected; feat->minor is not downgraded to patch.
      expect(bumpSpy).toHaveBeenCalledWith('0.24.0', 'minor', undefined);
      expect(version).toBe('0.25.0');
    });

    it('should downgrade an inferred breaking change to minor pre-1.0 in the prerelease flow (0.24.0 -> 0.25.0-next.0)', async () => {
      setupInferred('major');
      const bumpSpy = vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('0.25.0-next.0');

      const config = { ...defaultConfig, isPrerelease: true, prereleaseIdentifier: 'next' } as Config;
      const version = await calc(config, {
        latestTag: 'v0.24.0',
        versionPrefix: 'v',
        current: released('0.24.0'),
      });

      // The identifier is threaded through so bumpVersion emits the preminor-shaped 0.25.0-next.0.
      expect(bumpSpy).toHaveBeenCalledWith('0.24.0', 'minor', 'next');
      expect(version).toBe('0.25.0-next.0');
    });
  });

  describe('Error handling', () => {
    it('should rethrow errors during conventional bump calculation', async () => {
      recommendBump.mockImplementation(() => {
        throw new Error('Failed to analyze commits');
      });

      const options: CalcOptions = {
        latestTag: 'v1.0.0',
        versionPrefix: 'v',
        current: released('1.0.0'),
      };

      await expect(calc(defaultConfig as Config, options)).rejects.toThrow('Failed to analyze commits');
    });
  });

  describe('First release scenarios', () => {
    beforeEach(() => {
      vi.resetAllMocks();

      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify({ version: '1.0.0-beta.1' }));

      vi.spyOn(path, 'join').mockImplementation((...segments) => segments.join('/'));

      vi.spyOn(semver, 'prerelease').mockReturnValue(['beta', 1]);

      vi.spyOn(semver, 'parse').mockImplementation((version) => {
        if (version === '1.0.0-beta.1') {
          return {
            major: 1,
            minor: 0,
            patch: 0,
            prerelease: ['beta', 1],
          } as unknown as semver.SemVer;
        }
        if (version === '1.0.0-next.0') {
          return {
            major: 1,
            minor: 0,
            patch: 0,
            prerelease: ['next', 0],
          } as unknown as semver.SemVer;
        }
        return null;
      });

      vi.spyOn(semver, 'inc').mockImplementation((version, releaseType, identifier) => {
        if (!version) {
          return '1.0.0';
        }

        if (version === '1.0.0-beta.1' && releaseType === 'patch') {
          return '1.0.1';
        }
        if (version === '1.0.1' && releaseType === 'major') {
          return '2.0.0';
        }

        if (version === '1.0.1' && releaseType === 'minor') {
          return '1.1.0';
        }

        if (version === '1.0.0-beta.1' && releaseType === 'patch' && !identifier) {
          return '1.0.1';
        }

        if (version === '1.0.0' && releaseType === 'patch') {
          return '1.0.1';
        }

        if (identifier) {
          return `${version}-${identifier}.0`;
        }

        return '1.0.0-test';
      });
    });

    afterEach(() => {
      vi.clearAllMocks();
    });

    it('should apply bump to manifest version for first release with explicit bump', async () => {
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0');

      const options: CalcOptions = {
        latestTag: '',
        type: 'major',
        versionPrefix: 'v',
        path: '/test/path',
        current: firstRelease('1.0.0-beta.1'),
      };

      const version = await calc(defaultConfig as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-beta.1', 'major', undefined);
      expect(version).toBe('2.0.0');
    });

    it('should apply bump to prerelease manifest version on first release', async () => {
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('2.0.0');

      const config: Partial<Config> = {
        ...defaultConfig,
        type: 'major',
      };

      const options: CalcOptions = {
        latestTag: '',
        versionPrefix: 'v',
        path: '/test/path',
        current: firstRelease('1.0.0-next.0'),
      };

      const version = await calc(config as Config, options);
      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-next.0', 'major', undefined);
      expect(version).toBe('2.0.0');
    });

    it('should apply bump to stable manifest version on first release', async () => {
      vi.spyOn(semver, 'prerelease').mockReturnValue(null);
      vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.1');

      const config: Partial<Config> = {
        ...defaultConfig,
        type: 'patch',
      };

      const options: CalcOptions = {
        latestTag: '',
        versionPrefix: 'v',
        path: '/test/path',
        current: firstRelease('1.0.0'),
      };

      const version = await calc(config as Config, options);
      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'patch', undefined);
      expect(version).toBe('1.0.1');
    });
  });

  describe('Prerelease Logic Fix', () => {
    describe('prereleaseIdentifier config vs isPrerelease flag', () => {
      it('should NOT create prerelease when prereleaseIdentifier is in config but isPrerelease is not set', async () => {
        const config: Partial<Config> = {
          ...defaultConfig,
          prereleaseIdentifier: 'next',
          type: 'patch',
        };

        const options: CalcOptions = {
          latestTag: 'v1.0.0',
          versionPrefix: 'v',
          path: '/test',
          current: released('1.0.0'),
        };

        const result = await calc(config as Config, options);

        expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'patch', undefined);
        expect(result).toBe('1.0.1');
      });

      it('should create prerelease when prereleaseIdentifier is in config AND isPrerelease is true', async () => {
        const config: Partial<Config> = {
          ...defaultConfig,
          prereleaseIdentifier: 'next',
          type: 'patch',
          isPrerelease: true,
        };

        const options: CalcOptions = {
          latestTag: 'v1.0.0',
          versionPrefix: 'v',
          path: '/test',
          current: released('1.0.0'),
        };

        vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.1-next.0');

        const result = await calc(config as Config, options);

        expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0', 'patch', 'next');
        expect(result).toBe('1.0.1-next.0');
      });

      it('should handle existing prerelease correctly (even without isPrerelease flag)', async () => {
        const config: Partial<Config> = {
          ...defaultConfig,
          prereleaseIdentifier: 'next',
          type: 'patch',
        };

        const options: CalcOptions = {
          latestTag: 'v1.0.0-next.0',
          versionPrefix: 'v',
          path: '/test',
          current: released('1.0.0-next.0'),
        };

        vi.spyOn(semver, 'prerelease').mockReturnValue(['next', 0]);
        vi.spyOn(versionUtils, 'bumpVersion').mockReturnValue('1.0.0');

        const result = await calc(config as Config, options);

        expect(versionUtils.bumpVersion).toHaveBeenCalledWith('1.0.0-next.0', 'patch', undefined);
        expect(result).toBe('1.0.0');
      });
    });
  });

  describe('stableOnly mode (release:graduate without bump label)', () => {
    it('should graduate a prerelease package to its stable base version', async () => {
      const config: Partial<Config> = {
        ...defaultConfig,
        stableOnly: true,
      };

      const options: CalcOptions = {
        latestTag: 'v1.0.0-next.6',
        versionPrefix: 'v',
        path: '/test',
        current: released('1.0.0-next.6'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(['next', 6]);
      vi.spyOn(semver, 'parse').mockReturnValue({
        major: 1,
        minor: 0,
        patch: 0,
        prerelease: ['next', 6],
      } as unknown as semver.SemVer);

      const result = await calc(config as Config, options);

      expect(result).toBe('1.0.0');
      expect(versionUtils.bumpVersion).not.toHaveBeenCalled();
    });

    it('should skip an already-stable package when no bump label is set', async () => {
      const config: Partial<Config> = {
        ...defaultConfig,
        stableOnly: true,
      };

      const options: CalcOptions = {
        latestTag: 'v2.0.0',
        versionPrefix: 'v',
        path: '/test',
        current: released('2.0.0'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(null);

      const result = await calc(config as Config, options);

      expect(result).toBe('');
      expect(versionUtils.bumpVersion).not.toHaveBeenCalled();
    });

    it('should apply bump label to an already-stable package (release:graduate + bump:minor)', async () => {
      const config: Partial<Config> = {
        ...defaultConfig,
        stableOnly: true,
        type: 'minor',
      };

      const options: CalcOptions = {
        latestTag: 'v2.0.0',
        versionPrefix: 'v',
        path: '/test',
        current: released('2.0.0'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(null);

      const result = await calc(config as Config, options);

      expect(versionUtils.bumpVersion).toHaveBeenCalledWith('2.0.0', 'minor', undefined);
      expect(result).toBe('2.1.0');
    });

    it('should graduate a prerelease package even when a bump label is also set', async () => {
      const config: Partial<Config> = {
        ...defaultConfig,
        stableOnly: true,
        type: 'minor',
      };

      const options: CalcOptions = {
        latestTag: 'v1.0.0-next.6',
        versionPrefix: 'v',
        path: '/test',
        current: released('1.0.0-next.6'),
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(['next', 6]);
      vi.spyOn(semver, 'parse').mockReturnValue({
        major: 1,
        minor: 0,
        patch: 0,
        prerelease: ['next', 6],
      } as unknown as semver.SemVer);

      const result = await calc(config as Config, options);

      expect(result).toBe('1.0.0');
      expect(versionUtils.bumpVersion).not.toHaveBeenCalled();
    });

    it('should graduate regardless of conventional commits', async () => {
      const config: Partial<Config> = {
        ...defaultConfig,
        stableOnly: true,
      };

      const options: CalcOptions = {
        latestTag: 'v1.1.0-beta.3',
        versionPrefix: 'v',
        path: '/test',
        current: released('1.1.0-beta.3'),
        commits: { revisionRange: 'v1.0.0..HEAD', count: 0, commits: [] },
      };

      vi.spyOn(semver, 'prerelease').mockReturnValue(['beta', 3]);
      vi.spyOn(semver, 'parse').mockReturnValue({
        major: 1,
        minor: 1,
        patch: 0,
        prerelease: ['beta', 3],
      } as unknown as semver.SemVer);

      const result = await calc(config as Config, options);

      expect(result).toBe('1.1.0');
      expect(versionUtils.bumpVersion).not.toHaveBeenCalled();
    });
  });
});
