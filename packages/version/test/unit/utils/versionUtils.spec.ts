import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpVersion, normalizePrereleaseIdentifier } from '../../../src/utils/versionUtils.js';

vi.mock('node:fs');
vi.mock('node:path');
vi.mock('smol-toml');
vi.mock('../../../src/utils/logging.js');

describe('Version Utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('normalizePrereleaseIdentifier', () => {
    it('should return undefined when prereleaseIdentifier is undefined', () => {
      const result = normalizePrereleaseIdentifier(undefined);
      expect(result).toBeUndefined();
    });

    it('should return undefined when prereleaseIdentifier is false', () => {
      const result = normalizePrereleaseIdentifier(false);
      expect(result).toBeUndefined();
    });

    it('should return the string value when prereleaseIdentifier is a string', () => {
      const result = normalizePrereleaseIdentifier('beta');
      expect(result).toBe('beta');
    });

    it('should use "next" as default when prereleaseIdentifier is true and no config is provided', () => {
      const result = normalizePrereleaseIdentifier(true);
      expect(result).toBe('next');
    });

    it('should use config prereleaseIdentifier when prereleaseIdentifier is true and config has value', () => {
      const config = { prereleaseIdentifier: 'alpha' };
      const result = normalizePrereleaseIdentifier(true, config);
      expect(result).toBe('alpha');
    });

    it('should fallback to "next" when prereleaseIdentifier is true and config has no value', () => {
      const config = {};
      const result = normalizePrereleaseIdentifier(true, config);
      expect(result).toBe('next');
    });
  });

  describe('bumpVersion', () => {
    it('should do a full major bump on a prerelease version', () => {
      const result = bumpVersion('1.0.0-beta.1', 'major');
      expect(result).toBe('2.0.0');
    });

    it('should do a full minor bump on a prerelease version', () => {
      const result = bumpVersion('1.0.0-beta.1', 'minor');
      expect(result).toBe('1.1.0');
    });

    it('should do a full patch bump on a prerelease version', () => {
      const result = bumpVersion('1.0.0-beta.1', 'patch');
      expect(result).toBe('1.0.1');
    });

    it('should do a full major bump on 1.0.0-next.0', () => {
      const result = bumpVersion('1.0.0-next.0', 'major');
      expect(result).toBe('2.0.0');
    });

    it('should do a full major bump on 2.0.0-alpha.3', () => {
      const result = bumpVersion('2.0.0-alpha.3', 'major');
      expect(result).toBe('3.0.0');
    });

    it('should do a full major bump on 3.0.0-rc.1', () => {
      const result = bumpVersion('3.0.0-rc.1', 'major');
      expect(result).toBe('4.0.0');
    });

    it('should do a full minor bump on 2.1.0-next.4', () => {
      const result = bumpVersion('2.1.0-next.4', 'minor');
      expect(result).toBe('2.2.0');
    });

    it('should do a full minor bump on 3.5.0-beta.12', () => {
      const result = bumpVersion('3.5.0-beta.12', 'minor');
      expect(result).toBe('3.6.0');
    });

    it('should do a full patch bump on 4.0.1-rc.2', () => {
      const result = bumpVersion('4.0.1-rc.2', 'patch');
      expect(result).toBe('4.0.2');
    });

    it('should use standard increment for minor bump on 4.0.1-rc.2 (patch prerelease)', () => {
      const result = bumpVersion('4.0.1-rc.2', 'minor');
      expect(result).toBe('4.1.0');
    });

    it('should use the prerelease identifier for prerelease versions', () => {
      const result = bumpVersion('1.0.0', 'prerelease', 'alpha');
      expect(result).toBe('1.0.1-alpha.0');
    });

    it('should use premajor for standard bump types on stable versions with identifier', () => {
      const result = bumpVersion('1.0.0', 'major', 'alpha');
      expect(result).toBe('2.0.0-alpha.0');
    });

    describe('prerelease with standard bump types', () => {
      it('should handle --bump major --prerelease correctly (1.3.0 -> 2.0.0-next.0)', () => {
        const prereleaseId = normalizePrereleaseIdentifier(true);
        expect(prereleaseId).toBe('next');

        const result = bumpVersion('1.3.0', 'major', prereleaseId);
        expect(result).toBe('2.0.0-next.0');
      });

      it('should handle --bump minor --prerelease correctly (1.3.0 -> 1.4.0-next.0)', () => {
        const prereleaseId = normalizePrereleaseIdentifier(true);
        expect(prereleaseId).toBe('next');

        const result = bumpVersion('1.3.0', 'minor', prereleaseId);
        expect(result).toBe('1.4.0-next.0');
      });

      it('should handle --bump patch --prerelease correctly (1.3.1 -> 1.3.2-next.0)', () => {
        const prereleaseId = normalizePrereleaseIdentifier(true);
        expect(prereleaseId).toBe('next');

        const result = bumpVersion('1.3.1', 'patch', prereleaseId);
        expect(result).toBe('1.3.2-next.0');
      });
    });

    describe('prerelease increment on existing prerelease versions', () => {
      it('should increment prerelease counter with patch bump on 1.0.0-next.0', () => {
        const result = bumpVersion('1.0.0-next.0', 'patch', 'next');
        expect(result).toBe('1.0.0-next.1');
      });

      it('should increment prerelease counter with minor bump on 1.0.0-next.0', () => {
        const result = bumpVersion('1.0.0-next.0', 'minor', 'next');
        expect(result).toBe('1.0.0-next.1');
      });

      it('should increment prerelease counter with major bump on 1.0.0-next.0', () => {
        const result = bumpVersion('1.0.0-next.0', 'major', 'next');
        expect(result).toBe('1.0.0-next.1');
      });

      it('should increment prerelease counter with patch bump on 2.0.0-next.0', () => {
        const result = bumpVersion('2.0.0-next.0', 'patch', 'next');
        expect(result).toBe('2.0.0-next.1');
      });

      it('should increment prerelease counter with custom identifier', () => {
        const result = bumpVersion('1.0.0-beta.1', 'patch', 'beta');
        expect(result).toBe('1.0.0-beta.2');
      });
    });
  });
});
