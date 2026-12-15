import type { Package } from '@manypkg/get-packages';
import { buildDependencyGraph } from '@releasekit/core';
import { describe, expect, it, vi } from 'vitest';
import { type ReleaseRequest, selectRelease } from '../../../src/core/releaseSelection.js';
import type { Config } from '../../../src/types.js';

vi.mock('../../../src/utils/logging.js');

const pkg = (name: string) => ({ dir: `/ws/${name}`, packageJson: { name, version: '1.0.0' } }) as Package;
const [app, lib, util, other] = ['app', 'lib', 'util', 'other'].map(pkg);
const all = [app, lib, util, other];

/** app depends on lib, and lib on util. */
const graph = buildDependencyGraph(
  all.map((p) => ({
    name: p.packageJson.name,
    dir: p.dir,
    ecosystem: 'npm',
    deps: { app: ['lib'], lib: ['util'] }[p.packageJson.name] ?? [],
  })),
);
const changedOnly =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

const async = { sync: false } as Config;
const grouped = { sync: false, groups: { libs: { packages: ['lib', 'util'], sync: 'fixed' } } } as unknown as Config;

describe('selectRelease', () => {
  it.each<[string, Config, Package[], Partial<ReleaseRequest>, string[]]>([
    ['every releasable package without targets', async, all, {}, ['app', 'lib', 'util', 'other']],
    ['the targets', async, all, { targets: ['app', 'u*'] }, ['app', 'util']],
    [
      'every releasable package in group mode, which expands targets itself',
      grouped,
      all,
      { targets: ['lib'] },
      all.map((p) => p.packageJson.name),
    ],
    ['only releasable packages, whatever the targets', async, [app, lib], { targets: ['app', 'other'] }, ['app']],
    ['the targets less the excluded', async, all, { targets: ['app', 'lib'], exclude: ['lib'] }, ['app']],
    [
      "the targets' changed dependencies",
      async,
      all,
      { targets: ['app'], prerequisites: { graph, changed: changedOnly('lib', 'util') } },
      ['app', 'lib', 'util'],
    ],
    [
      'a changed dependency through an unchanged one, but not a changed package it does not depend on',
      async,
      all,
      { targets: ['app'], prerequisites: { graph, changed: changedOnly('util', 'other') } },
      ['app', 'util'],
    ],
    [
      'nothing when the targets match no package',
      async,
      all,
      { targets: ['missing'], prerequisites: { graph, changed: changedOnly('lib') } },
      [],
    ],
    [
      'no excluded prerequisite',
      async,
      all,
      { targets: ['app'], exclude: ['lib'], prerequisites: { graph, changed: changedOnly('lib', 'util') } },
      ['app', 'util'],
    ],
  ])('should select %s', (_, config, releasable, request, expected) => {
    const selection = selectRelease({ candidates: all, releasable }, config, { targets: [], exclude: [], ...request });

    expect(selection.packages.map((p) => p.packageJson.name)).toEqual(expected);
  });

  it('should widen the targets by the prerequisites and record what each prerequisite is for', () => {
    const selection = selectRelease({ candidates: all, releasable: all }, async, {
      targets: ['app'],
      exclude: [],
      prerequisites: { graph, changed: changedOnly('lib') },
    });

    expect(selection.targets).toEqual(['app', 'lib']);
    expect(selection.prerequisites?.overrideScope).toEqual(['app']);
    expect(selection.prerequisites?.prerequisiteOf).toEqual({ lib: ['app'] });
  });

  it('should leave the targets as given without prerequisites', () => {
    const selection = selectRelease({ candidates: all, releasable: all }, async, { targets: ['app'], exclude: [] });

    expect(selection.targets).toEqual(['app']);
    expect(selection.prerequisites).toBeUndefined();
  });
});
