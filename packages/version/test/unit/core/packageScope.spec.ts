import type { Package } from '@manypkg/get-packages';
import { describe, expect, it, vi } from 'vitest';
import { createEntryLabeller } from '../../../src/core/packageScope.js';
import type { Config } from '../../../src/types.js';
import * as logging from '../../../src/utils/logging.js';

const pkg = (name: string, dir: string): Package =>
  ({ dir: `/ws/${dir}`, relativeDir: dir, packageJson: { name, version: '1.0.0' } }) as Package;

const discovered = [
  pkg('@wdio/tauri-service', 'packages/tauri-service'),
  pkg('@wdio/tauri-plugin', 'packages/tauri-plugin-api'),
  pkg('@wdio/dioxus-service', 'packages/dioxus-service'),
  pkg('@wdio/native-utils', 'packages/native-utils'),
  pkg('@wdio/native-spy', 'packages/native-spy'),
  pkg('example-spy', 'examples/native-spy'),
  pkg('native-utils', 'crates/native-utils'),
];
const config = {
  primaryPackages: ['@wdio/tauri-service', '@wdio/dioxus-service'],
  commitScopes: { tauri: '@wdio/tauri-service', dioxus: '@wdio/dioxus-service' },
  groups: {
    tauri: { sync: 'independent', packages: ['@wdio/tauri-*'] },
    native: { sync: 'independent', packages: ['@wdio/native-*'] },
  },
} as unknown as Config;

const labelOf = (packageName: string, scope: string | undefined, over: Partial<Config> = {}) =>
  createEntryLabeller({ discovered }, { ...config, ...over })(packageName, { type: 'fix', description: 'x', scope })
    .packageScope;
const bundledLabelOf = (packageName: string, scope: string) =>
  createEntryLabeller({ discovered }, config)(packageName, { type: 'fix', description: 'x', scope }).bundledScope;

describe('createEntryLabeller', () => {
  it.each([
    ['its unscoped name', '@wdio/native-utils', 'native-utils', ''],
    ["its unscoped name, though it's another package's directory", '@wdio/native-spy', 'native-spy', ''],
    ["its directory name, though it's another package's name", 'example-spy', 'native-spy', ''],
    ['its directory name', '@wdio/tauri-plugin', 'tauri-plugin-api', ''],
    ['a configured scope', '@wdio/tauri-service', 'tauri', ''],
    ['its name beside another', '@wdio/native-utils', 'tauri, native-utils', 'tauri'],
    ['its name beside a scope that names no package', '@wdio/tauri-service', 'tauri,ci', 'ci'],
    ['its name beside its primary and another', '@wdio/tauri-plugin', 'tauri-plugin,tauri,dioxus', 'tauri,dioxus'],
    ['a member, under the primary', '@wdio/tauri-service', 'tauri,tauri-plugin', 'tauri-plugin'],
  ])('should drop %s', (_, packageName, scope, expected) => {
    expect(labelOf(packageName, scope)).toBe(expected);
  });

  it.each([
    ['no scope', '@wdio/native-utils', undefined],
    ['a scope that names no package', '@wdio/native-utils', 'deps'],
    ["a group-mate's name in a group with no primary", '@wdio/native-utils', 'native-spy'],
    ["its primary's name", '@wdio/tauri-plugin', 'tauri'],
  ])('should leave %s alone', (_, packageName, scope) => {
    expect(labelOf(packageName, scope)).toBeUndefined();
  });

  it.each([
    ["its primary's name", '@wdio/tauri-plugin', 'tauri', ''],
    ['its unit and another primary', '@wdio/tauri-plugin', 'tauri,dioxus', ''],
    ['nothing for only another primary', '@wdio/tauri-plugin', 'dioxus', undefined],
    ['nothing more than its own name', '@wdio/tauri-plugin', 'tauri-plugin', undefined],
    ["nothing outside a primary's group", '@wdio/native-utils', 'native-utils,native-spy', undefined],
  ])("should drop %s under a primary's heading", (_, packageName, scope, expected) => {
    expect(bundledLabelOf(packageName, scope)).toBe(expected);
  });

  it('should drop only the package itself in a sync release, which has no release units', () => {
    expect(labelOf('@wdio/tauri-plugin', 'tauri,tauri-plugin', { sync: true, groups: undefined })).toBe('tauri');
    expect(labelOf('@wdio/tauri-plugin', 'tauri', { sync: true, groups: undefined })).toBeUndefined();
  });

  it('should ignore a configured scope whose package is not in the workspace, with a warning', () => {
    const log = vi.spyOn(logging, 'log').mockImplementation(() => {});

    expect(
      labelOf('@wdio/native-utils', 'native', { commitScopes: { native: '@wdio/flutter-service' } }),
    ).toBeUndefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining("names '@wdio/flutter-service'"), 'warning');
  });
});
