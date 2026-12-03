import type { Package } from '@manypkg/get-packages';
import { buildDependencyGraph, type GraphPackage } from '@releasekit/core';
import { describe, expect, it } from 'vitest';
import { resolvePrerequisiteTargets, resolveReleasedPrerequisites } from '../../../src/core/prerequisiteScope.js';
import type { Config } from '../../../src/types.js';

function pkg(name: string): Package {
  return { dir: `/ws/${name}`, relativeDir: name, packageJson: { name, version: '1.0.0' } } as unknown as Package;
}
function gpkg(name: string, deps: string[]): GraphPackage {
  return { name, dir: `/ws/${name}`, ecosystem: 'npm', deps };
}
const baseConfig = (overrides: Partial<Config> = {}): Config =>
  ({
    sync: false,
    preset: 'conventionalcommits',
    packages: [],
    tagTemplate: '',
    versionPrefix: '',
    ...overrides,
  }) as Config;

const packages = [pkg('core'), pkg('utils'), pkg('types'), pkg('app')];
const graph = buildDependencyGraph([
  gpkg('core', []),
  gpkg('utils', ['core']),
  gpkg('types', ['core']),
  gpkg('app', ['utils', 'types']),
]);

describe('resolvePrerequisiteTargets', () => {
  it('should pull changed transitive deps in as targets while scoping the override to the explicit target', () => {
    const result = resolvePrerequisiteTargets(graph, packages, baseConfig(), ['app'], () => true);
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils', 'types', 'core']));
    expect(result.overrideScope).toEqual(['app']);
    expect(result.prerequisiteOf).toEqual({ utils: ['app'], types: ['app'], core: ['app'] });
  });

  it('should not pull in unchanged dependencies', () => {
    const result = resolvePrerequisiteTargets(graph, packages, baseConfig(), ['app'], (n) => n === 'utils');
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils']));
    expect(result.overrideScope).toEqual(['app']);
  });

  it('should expand an explicit target to its whole group for the override scope', () => {
    const config = baseConfig({ groups: { g: { packages: ['app', 'utils'], sync: 'fixed' } } });
    const result = resolvePrerequisiteTargets(graph, packages, config, ['app'], () => false);
    expect(new Set(result.overrideScope)).toEqual(new Set(['app', 'utils']));
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils']));
  });

  it('should derive prerequisites from the group-expanded target set', () => {
    const config = baseConfig({ groups: { g: { packages: ['app', 'utils'], sync: 'fixed' } } });
    const result = resolvePrerequisiteTargets(graph, packages, config, ['app'], (n) => n === 'core');
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils', 'core']));
    expect(new Set(result.overrideScope)).toEqual(new Set(['app', 'utils']));
    expect(result.targets).not.toContain('types');
  });
});

describe('resolveReleasedPrerequisites', () => {
  const releasePackages = [pkg('app'), pkg('lib'), pkg('util'), pkg('base')];
  const releaseGraph = buildDependencyGraph([
    gpkg('app', ['lib']),
    gpkg('lib', []),
    gpkg('util', ['base']),
    gpkg('base', []),
  ]);
  const groupedConfig = baseConfig({
    groups: { libs: { packages: ['lib', 'util'], sync: 'fixed' } },
    overrideScope: ['app'],
  });

  it("should derive changed dependencies from a prerequisite's releasing group-mate", () => {
    const result = resolveReleasedPrerequisites(
      releaseGraph,
      releasePackages,
      groupedConfig,
      ['app', 'lib'],
      ['lib', 'util'],
      { lib: ['app'] },
      (name) => name === 'base',
    );

    expect(result.targets).toEqual(['base']);
    expect(result.prerequisiteOf).toEqual({ base: ['app'] });
  });

  it('should preserve the explicit target as the origin of its direct dependency', () => {
    const result = resolveReleasedPrerequisites(
      releaseGraph,
      releasePackages,
      groupedConfig,
      ['app'],
      ['app'],
      {},
      (name) => name === 'lib',
    );

    expect(result.targets).toEqual(['lib']);
    expect(result.prerequisiteOf).toEqual({ lib: ['app'] });
  });

  it('should carry an existing prerequisite origin through later expansion', () => {
    const result = resolveReleasedPrerequisites(
      releaseGraph,
      releasePackages,
      baseConfig(),
      ['util'],
      ['util'],
      { util: ['app'] },
      (name) => name === 'base',
    );

    expect(result.targets).toEqual(['base']);
    expect(result.prerequisiteOf).toEqual({ base: ['app'] });
  });

  it('should merge another origin into an existing prerequisite without adding it again', () => {
    const sharedPackages = [pkg('appA'), pkg('appB'), pkg('lib'), pkg('util'), pkg('base')];
    const sharedGraph = buildDependencyGraph([
      gpkg('appA', ['base']),
      gpkg('appB', ['lib']),
      gpkg('lib', []),
      gpkg('util', ['base']),
      gpkg('base', []),
    ]);
    const config = baseConfig({
      groups: { libs: { packages: ['lib', 'util'], sync: 'fixed' } },
      overrideScope: ['appA', 'appB'],
    });

    const result = resolveReleasedPrerequisites(
      sharedGraph,
      sharedPackages,
      config,
      ['appA', 'appB', 'base', 'lib'],
      ['lib', 'util'],
      { base: ['appA'], lib: ['appB'] },
      (name) => name === 'base',
    );

    expect(result.targets).toEqual([]);
    expect(result.prerequisiteOf).toEqual({ base: ['appA', 'appB'] });
  });

  it('should return no additions when the releasing packages have no new changed dependencies', () => {
    const result = resolveReleasedPrerequisites(
      releaseGraph,
      releasePackages,
      groupedConfig,
      ['app', 'lib', 'util', 'base'],
      ['lib', 'util'],
      { lib: ['app'] },
      () => true,
    );

    expect(result).toEqual({ targets: [], prerequisiteOf: {} });
  });
});
