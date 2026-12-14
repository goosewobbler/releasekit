import type { Package } from '@manypkg/get-packages';
import { buildDependencyGraph, type GraphPackage } from '@releasekit/core';
import { describe, expect, it, vi } from 'vitest';
import { PrerequisiteScope } from '../../../src/core/prerequisiteScope.js';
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

describe('PrerequisiteScope.resolve', () => {
  it('should pull changed transitive deps in as targets while scoping the override to the explicit target', () => {
    const result = PrerequisiteScope.resolve(graph, packages, baseConfig(), ['app'], () => true);
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils', 'types', 'core']));
    expect(result.overrideScope).toEqual(['app']);
    expect(result.prerequisiteOf).toEqual({ utils: ['app'], types: ['app'], core: ['app'] });
  });

  it('should not pull in unchanged dependencies', () => {
    const result = PrerequisiteScope.resolve(graph, packages, baseConfig(), ['app'], (n) => n === 'utils');
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils']));
    expect(result.overrideScope).toEqual(['app']);
  });

  it('should expand an explicit target to its whole group for the override scope', () => {
    const config = baseConfig({ groups: { g: { packages: ['app', 'utils'], sync: 'fixed' } } });
    const result = PrerequisiteScope.resolve(graph, packages, config, ['app'], () => false);
    expect(new Set(result.overrideScope)).toEqual(new Set(['app', 'utils']));
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils']));
  });

  it('should derive prerequisites from the group-expanded target set', () => {
    const config = baseConfig({ groups: { g: { packages: ['app', 'utils'], sync: 'fixed' } } });
    const result = PrerequisiteScope.resolve(graph, packages, config, ['app'], (n) => n === 'core');
    expect(new Set(result.targets)).toEqual(new Set(['app', 'utils', 'core']));
    expect(new Set(result.overrideScope)).toEqual(new Set(['app', 'utils']));
    expect(result.targets).not.toContain('types');
  });
});

describe('PrerequisiteScope.expandThrough', () => {
  const libsGroup = { libs: { packages: ['lib', 'util'], sync: 'fixed' as const } };

  it("should add the changed dependencies of a prerequisite's releasing group-mate", async () => {
    const scope = PrerequisiteScope.resolve(
      buildDependencyGraph([gpkg('app', ['lib']), gpkg('lib', []), gpkg('util', ['base']), gpkg('base', [])]),
      [pkg('app'), pkg('lib'), pkg('util'), pkg('base')],
      baseConfig({ groups: libsGroup }),
      ['app'],
      (name) => name === 'lib' || name === 'base',
    );
    const plan = vi.fn(async () => ['lib', 'util']);

    const releaseCount = await scope.expandThrough(plan);

    expect(new Set(scope.targets)).toEqual(new Set(['app', 'lib', 'base']));
    expect(scope.prerequisiteOf).toEqual({ lib: ['app'], base: ['app'] });
    expect(releaseCount).toBe(4);
    expect(plan).toHaveBeenCalledTimes(2);
    expect(plan.mock.lastCall?.[0]).toContain('base');
  });

  it('should keep expanding until a plan adds nothing, tracing each addition to the explicit target', async () => {
    const scope = PrerequisiteScope.resolve(
      buildDependencyGraph([
        gpkg('app', ['lib']),
        gpkg('lib', []),
        gpkg('util', ['base']),
        gpkg('base', []),
        gpkg('extra', ['deep']),
        gpkg('deep', []),
      ]),
      [pkg('app'), pkg('lib'), pkg('util'), pkg('base'), pkg('extra'), pkg('deep')],
      baseConfig({ groups: { ...libsGroup, core: { packages: ['base', 'extra'], sync: 'fixed' } } }),
      ['app'],
      (name) => ['lib', 'base', 'deep'].includes(name),
    );

    await scope.expandThrough(async (targets) =>
      targets.includes('base') ? ['lib', 'util', 'base', 'extra'] : ['lib', 'util'],
    );

    expect(new Set(scope.targets)).toEqual(new Set(['app', 'lib', 'base', 'deep']));
    expect(scope.prerequisiteOf).toEqual({ lib: ['app'], base: ['app'], deep: ['app'] });
  });

  it('should merge another origin into a prerequisite already in the release', async () => {
    const scope = PrerequisiteScope.resolve(
      buildDependencyGraph([
        gpkg('appA', ['base']),
        gpkg('appB', ['lib']),
        gpkg('lib', []),
        gpkg('util', ['base']),
        gpkg('base', []),
      ]),
      [pkg('appA'), pkg('appB'), pkg('lib'), pkg('util'), pkg('base')],
      baseConfig({ groups: libsGroup }),
      ['appA', 'appB'],
      (name) => name === 'lib' || name === 'base',
    );

    await scope.expandThrough(async () => ['lib', 'util']);

    expect(new Set(scope.targets)).toEqual(new Set(['appA', 'appB', 'lib', 'base']));
    expect(scope.prerequisiteOf).toEqual({ base: ['appA', 'appB'], lib: ['appB'] });
  });

  it('should trace an origin that reaches a group-mate after its dependencies were traced', async () => {
    const scope = PrerequisiteScope.resolve(
      buildDependencyGraph([
        gpkg('appA', ['lib']),
        gpkg('appC', ['base']),
        gpkg('appD', ['q']),
        gpkg('lib', []),
        gpkg('util', ['base']),
        gpkg('base', []),
        gpkg('q', []),
        gpkg('z', ['lib']),
      ]),
      ['appA', 'appC', 'appD', 'lib', 'util', 'base', 'q', 'z'].map(pkg),
      baseConfig({ groups: { ...libsGroup, qs: { packages: ['q', 'z'], sync: 'fixed' } } }),
      ['appA', 'appC', 'appD'],
      (name) => ['lib', 'base', 'q'].includes(name),
    );

    await scope.expandThrough(async () => ['lib', 'util', 'q', 'z']);

    expect(new Set(scope.prerequisiteOf.lib)).toEqual(new Set(['appA', 'appD']));
    expect(new Set(scope.prerequisiteOf.base)).toEqual(new Set(['appC', 'appA', 'appD']));
  });

  it("should trace a prerequisite through a group-mate to every target that releases the mate's group", async () => {
    const scope = PrerequisiteScope.resolve(
      buildDependencyGraph([
        gpkg('appA', ['lib']),
        gpkg('appC', ['util']),
        gpkg('lib', []),
        gpkg('util', ['base']),
        gpkg('base', []),
      ]),
      ['appA', 'appC', 'lib', 'util', 'base'].map(pkg),
      baseConfig({ groups: libsGroup }),
      ['appA', 'appC'],
      () => true,
    );

    await scope.expandThrough(async () => ['lib', 'util']);

    expect(new Set(scope.prerequisiteOf.base)).toEqual(new Set(['appA', 'appC']));
  });

  it('should leave the scope unchanged when the plan releases nothing new', async () => {
    const scope = PrerequisiteScope.resolve(graph, packages, baseConfig(), ['app'], (n) => n === 'utils');

    const releaseCount = await scope.expandThrough(async () => ['app', 'utils']);

    expect(new Set(scope.targets)).toEqual(new Set(['app', 'utils']));
    expect(scope.prerequisiteOf).toEqual({ utils: ['app'] });
    expect(releaseCount).toBe(2);
  });
});
