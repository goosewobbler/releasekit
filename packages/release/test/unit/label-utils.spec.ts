import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LABELS,
  graduatedPackageFromLabel,
  graduatePackageLabel,
  isGraduatePackageLabel,
  resolveScopeToTarget,
} from '../../src/label-utils.js';

describe('per-package graduate labels', () => {
  it('should build a graduate:<package> label from a package name', () => {
    expect(graduatePackageLabel('@scope/pkg')).toBe('graduate:@scope/pkg');
  });

  it('should recognise a per-package graduate label', () => {
    expect(isGraduatePackageLabel('graduate:@scope/pkg')).toBe(true);
    expect(isGraduatePackageLabel('graduate:core')).toBe(true);
  });

  it('should not treat the bare prefix, the whole-batch graduate, or unrelated labels as per-package', () => {
    expect(isGraduatePackageLabel('graduate:')).toBe(false);
    expect(isGraduatePackageLabel('release:graduate')).toBe(false);
    expect(isGraduatePackageLabel('bump:major')).toBe(false);
  });

  it('should extract the package name from a per-package graduate label, undefined otherwise', () => {
    expect(graduatedPackageFromLabel('graduate:@scope/pkg')).toBe('@scope/pkg');
    expect(graduatedPackageFromLabel('release:graduate')).toBeUndefined();
    expect(graduatedPackageFromLabel('graduate:')).toBeUndefined();
  });

  it('should honour a renamed graduatePackagePrefix', () => {
    const labels = { ...DEFAULT_LABELS, graduatePackagePrefix: 'promote/' };
    expect(graduatePackageLabel('@scope/pkg', labels)).toBe('promote/@scope/pkg');
    expect(isGraduatePackageLabel('promote/@scope/pkg', labels)).toBe(true);
    expect(graduatedPackageFromLabel('promote/@scope/pkg', labels)).toBe('@scope/pkg');
    expect(isGraduatePackageLabel('graduate:@scope/pkg', labels)).toBe(false);
  });

  it('should fall back to the default prefix when a partial config omits it', () => {
    const partial = { graduate: 'release:graduate' };
    expect(graduatePackageLabel('core', partial)).toBe('graduate:core');
    expect(isGraduatePackageLabel('graduate:core', partial)).toBe(true);
  });
});

describe('resolveScopeToTarget', () => {
  it('should resolve prefixed scope name (scope:electron)', () => {
    const result = resolveScopeToTarget('electron', {
      'scope:electron': '@wdio/electron-*',
      'scope:tauri': '@wdio/tauri-*',
    });
    expect(result).toBe('@wdio/electron-*');
  });

  it('should resolve bare scope name when prefixed not found', () => {
    const result = resolveScopeToTarget('electron', {
      electron: '@wdio/electron-*',
      tauri: '@wdio/tauri-*',
    });
    expect(result).toBe('@wdio/electron-*');
  });

  it('should prefer prefixed over bare when both exist', () => {
    const result = resolveScopeToTarget('electron', {
      'scope:electron': '@wdio/electron-scope-*',
      electron: '@wdio/electron-bare-*',
    });
    expect(result).toBe('@wdio/electron-scope-*');
  });

  it('should throw when scope not found', () => {
    expect(() =>
      resolveScopeToTarget('unknown', {
        'scope:electron': '@wdio/electron-*',
      }),
    ).toThrow('Scope "unknown" not found in ci.scopeLabels. Available: scope:electron');
  });
});
