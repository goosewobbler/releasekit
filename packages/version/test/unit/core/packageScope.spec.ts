import type { Package } from '@manypkg/get-packages';
import { buildDependencyGraph } from '@releasekit/core';
import { describe, expect, it, vi } from 'vitest';
import { createEntryLabeller } from '../../../src/core/packageScope.js';
import type { Config } from '../../../src/types.js';
import * as logging from '../../../src/utils/logging.js';

vi.mock('../../../src/core/workspaceGraph.js', () => ({
  buildWorkspaceGraph: (packages: Package[]) =>
    buildDependencyGraph(
      packages.map((p) => ({
        name: p.packageJson.name,
        dir: p.dir,
        ecosystem: 'npm',
        deps: Object.keys(p.packageJson.dependencies ?? {}),
      })),
    ),
}));

const pkg = (name: string, dir: string, deps: string[] = []): Package =>
  ({
    dir: `/ws/${dir}`,
    relativeDir: dir,
    packageJson: { name, version: '1.0.0', dependencies: Object.fromEntries(deps.map((d) => [d, '*'])) },
  }) as Package;

const discovered = [
  pkg('@wdio/tauri-service', 'packages/tauri-service', ['@wdio/native-utils']),
  pkg('@wdio/tauri-plugin', 'packages/tauri-plugin-api'),
  pkg('@wdio/dioxus-service', 'packages/dioxus-service', ['@wdio/native-utils', '@wdio/tauri-plugin']),
  pkg('@wdio/electron-service', 'packages/electron-service'),
  pkg('@wdio/demo-service', 'examples/demo-service', ['@wdio/native-utils']),
  pkg('@wdio/native-utils', 'packages/native-utils'),
  pkg('@wdio/native-spy', 'packages/native-spy'),
  pkg('example-spy', 'examples/native-spy'),
  pkg('native-utils', 'crates/native-utils'),
];
const releasable = discovered.filter((p) => p.packageJson.name !== '@wdio/demo-service');
const config = {
  primaryPackages: ['@wdio/tauri-service', '@wdio/dioxus-service', '@wdio/electron-service', '@wdio/demo-service'],
  commitScopes: { tauri: '@wdio/tauri-service', dioxus: '@wdio/dioxus-service' },
  groups: {
    tauri: { sync: 'independent', packages: ['@wdio/tauri-*'] },
    native: { sync: 'independent', packages: ['@wdio/native-*'] },
  },
} as unknown as Config;

const label = (packageName: string, scope: string | undefined, over: Partial<Config> = {}) =>
  createEntryLabeller({ discovered, releasable }, { ...config, ...over })(packageName, {
    type: 'fix',
    description: 'x',
    scope,
  });
const labelOf = (...args: Parameters<typeof label>) => label(...args).packageScope;

describe('createEntryLabeller', () => {
  it.each([
    ['its unscoped name', '@wdio/native-utils', 'native-utils', ''],
    ["its unscoped name, though it's another package's directory", '@wdio/native-spy', 'native-spy', ''],
    ["its directory name, though it's another package's name", 'example-spy', 'native-spy', ''],
    ['its directory name', '@wdio/tauri-plugin', 'tauri-plugin-api', ''],
    ['a configured scope', '@wdio/tauri-service', 'tauri', ''],
    ['its name beside another', '@wdio/native-utils', 'tauri, native-utils', 'tauri'],
    ['its name beside a scope that names no package', '@wdio/tauri-service', 'tauri,ci', 'ci'],
    ["a group-mate's primary", '@wdio/tauri-plugin', 'tauri', ''],
    ["a group-mate's unit and another primary", '@wdio/tauri-plugin', 'tauri-plugin,tauri,dioxus', ''],
    ['a member, under the primary', '@wdio/tauri-service', 'tauri,tauri-plugin', 'tauri-plugin'],
  ])('should drop %s', (_, packageName, scope, expected) => {
    expect(labelOf(packageName, scope)).toBe(expected);
  });

  it.each([
    ['no scope', '@wdio/native-utils', undefined],
    ['a scope that names no package', '@wdio/native-utils', 'deps'],
    ["a group-mate's name in a group with no primary", '@wdio/native-utils', 'native-spy'],
    ["only another primary's name", '@wdio/tauri-plugin', 'dioxus'],
  ])('should leave %s alone', (_, packageName, scope) => {
    expect(labelOf(packageName, scope)).toBeUndefined();
  });

  it('should drop only the package itself in a sync release, which has no release units', () => {
    expect(labelOf('@wdio/tauri-plugin', 'tauri,tauri-plugin', { sync: true, groups: undefined })).toBe('tauri');
    expect(labelOf('@wdio/tauri-plugin', 'tauri', { sync: true, groups: undefined })).toBeUndefined();
  });

  it.each([
    ['a primary', '@wdio/native-utils', 'tauri', ['@wdio/tauri-service']],
    ["a primary's group-mate", '@wdio/native-utils', 'tauri-plugin', ['@wdio/tauri-service']],
    ['two primaries', '@wdio/native-utils', 'tauri,dioxus', ['@wdio/tauri-service', '@wdio/dioxus-service']],
    ['a primary and the shared package', '@wdio/native-utils', 'tauri,native-utils', ['@wdio/tauri-service']],
    ['a shared package only', '@wdio/native-utils', 'native-utils', undefined],
    ['a primary and an unknown name', '@wdio/native-utils', 'tauri,flutter', undefined],
    ["a primary that isn't released", '@wdio/native-utils', 'demo-service', undefined],
    ["a primary that doesn't bundle the package", '@wdio/native-utils', 'electron-service', undefined],
    ["a group-mate's primary", '@wdio/tauri-plugin', 'tauri', ['@wdio/tauri-service']],
    ['a group-mate only', '@wdio/tauri-plugin', 'tauri-plugin', undefined],
    [
      "another primary, on a group-mate's entry",
      '@wdio/tauri-plugin',
      'dioxus',
      ['@wdio/tauri-service', '@wdio/dioxus-service'],
    ],
  ])('should assign an entry whose scope names %s', (_, packageName, scope, primaries) => {
    expect(label(packageName, scope).primaries).toEqual(primaries);
  });

  it('should ignore a configured scope whose package is not in the workspace, with a warning', () => {
    const log = vi.spyOn(logging, 'log').mockImplementation(() => {});

    expect(
      labelOf('@wdio/native-utils', 'native', { commitScopes: { native: '@wdio/flutter-service' } }),
    ).toBeUndefined();

    expect(log).toHaveBeenCalledWith(expect.stringContaining("names '@wdio/flutter-service'"), 'warning');
  });
});
