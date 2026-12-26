import type { Package } from '@manypkg/get-packages';
import { buildDependencyGraph } from '@releasekit/core';
import type { Git } from '@releasekit/git';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as commitParser from '../../../src/changelog/commitParser.js';
import { recordBundledReleases } from '../../../src/core/bundling.js';
import { createEntryLabeller } from '../../../src/core/packageScope.js';
import * as history from '../../../src/record/history.js';
import type { VersionRecord } from '../../../src/record/recordFile.js';
import type { Config, CurrentVersion } from '../../../src/types.js';
import {
  addChangelogData,
  enableJsonOutput,
  getJsonData,
  setVersioningStrategy,
} from '../../../src/utils/jsonOutput.js';
import { entriesOfRange, rangeOf } from '../../utils/commitRange.js';

vi.mock('../../../src/record/history.js');
vi.mock('../../../src/changelog/commitParser.js');
vi.mock('../../../src/core/workspaceGraph.js', () => ({
  buildWorkspaceGraph: (packages: Package[]) =>
    buildDependencyGraph(
      packages.map((p) => ({
        name: p.packageJson.name,
        dir: p.dir,
        ecosystem: 'npm',
        deps: Object.keys((p.packageJson as { dependencies?: Record<string, string> }).dependencies ?? {}),
      })),
    ),
}));

function pkg(name: string, deps: string[] = []): Package {
  return {
    dir: `/ws/${name}`,
    relativeDir: name,
    packageJson: { name, version: '1.0.0', dependencies: Object.fromEntries(deps.map((d) => [d, '*'])) },
  } as unknown as Package;
}

const config = {
  versionPrefix: 'v',
  preset: 'angular',
  primaryPackages: ['app', 'cli'],
} as unknown as Config;

const packages = [pkg('app', ['lib']), pkg('cli', ['lib', 'app']), pkg('lib')];

/** One line of history: each commit descends from those before it. */
const commits = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'HEAD'];
let tags: string[] = [];
const git = {
  isAncestor: async (commit: string, of: string) => commits.indexOf(commit) <= commits.indexOf(of),
  refExists: async (ref: string) => tags.includes(ref),
  independent: async (list: string[]) => [list.reduce((a, b) => (commits.indexOf(a) > commits.indexOf(b) ? a : b))],
} as unknown as Git;

/** Each package's recorded releases, oldest first. */
const recorded: Record<string, Array<{ version: string; at: string }>> = {
  app: [
    { version: '1.0.0', at: 'c0' },
    { version: '1.1.0', at: 'c3' },
  ],
  cli: [{ version: '1.0.0', at: 'c1' }],
  lib: [
    { version: '1.0.0', at: 'c0' },
    { version: '1.0.1', at: 'c2' },
    { version: '1.0.2', at: 'c4' },
  ],
  svc: [
    { version: '1.0.0', at: 'c0' },
    { version: '2.0.0-next.1', at: 'c3' },
  ],
};

/** Each package's entry before this run: its last recorded release. */
let currents: Record<string, CurrentVersion> = {};
const record = {
  current: (p: Package) => currents[p.packageJson.name] ?? { version: '1.0.0', recorded: false },
  snapshot: () => ({}),
} as unknown as VersionRecord;

function changelog(name: string, from: string, version: string) {
  addChangelogData({
    packageName: name,
    version,
    previousVersion: null,
    revisionRange: `${from}..HEAD`,
    repoUrl: null,
    entries: [{ type: 'fix', description: `fix ${name}` }],
  });
}

function bundle(list = packages, cfg = config) {
  const workspace = { root: '/ws', discovered: list, releasable: list };
  return recordBundledReleases(getJsonData(), workspace, cfg, record, createEntryLabeller(workspace, cfg), git);
}

describe('recordBundledReleases', () => {
  beforeEach(() => {
    enableJsonOutput(true);
    setVersioningStrategy('async');
    tags = [];
    currents = {
      app: { version: '1.1.0', recorded: true, at: 'c3' },
      cli: { version: '1.0.0', recorded: true, at: 'c1' },
      svc: { version: '2.0.0-next.1', recorded: true, at: 'c3', lastStable: { version: '1.0.0', at: 'c0' } },
    };
    vi.mocked(history.recordedReleases).mockResolvedValue(
      new Map(Object.entries(recorded).map(([name, releases]) => [name, releases])),
    );
    vi.mocked(commitParser.recordCommits).mockResolvedValue(new Set());
    vi.mocked(commitParser.changelogEntriesOf).mockImplementation(entriesOfRange);
    vi.mocked(commitParser.readCommitRange).mockImplementation(async (_dir, range) =>
      rangeOf([{ type: 'fix', description: `commits in ${range}` }]),
    );
  });

  it("should give each primary its dependencies' releases since its own previous release, storing each once", async () => {
    changelog('app', 'c3', '1.2.0');
    changelog('cli', 'c1', '1.0.1');

    await bundle();

    const output = getJsonData();
    expect(Object.fromEntries(output.changelogs.map((c) => [c.packageName, c.bundled]))).toEqual({
      app: [{ packageName: 'lib', versions: ['1.0.2'] }],
      cli: [{ packageName: 'lib', versions: ['1.0.1', '1.0.2'] }],
    });
    expect(
      Object.fromEntries(
        (output.bundledReleases ?? []).map((r) => [`${r.packageName}@${r.version}`, r.entries[0]?.description]),
      ),
    ).toEqual({
      'lib@1.0.1': 'commits in c0..c2',
      'lib@1.0.2': 'commits in c2..c4',
    });
  });

  it("should leave a dependency's release out of the primaries its commits' scopes don't name", async () => {
    vi.mocked(commitParser.readCommitRange).mockImplementation(async (_dir, range) =>
      rangeOf([{ type: 'fix', description: `commits in ${range}`, scope: 'cli' }]),
    );
    changelog('app', 'c3', '1.2.0');
    changelog('cli', 'c1', '1.0.1');

    await bundle();

    expect(Object.fromEntries(getJsonData().changelogs.map((c) => [c.packageName, c.bundled]))).toEqual({
      app: undefined,
      cli: [{ packageName: 'lib', versions: ['1.0.1', '1.0.2'] }],
    });
  });

  it("should record an earlier release's tag, when it has one", async () => {
    tags = ['refs/tags/lib@v1.0.2'];
    changelog('cli', 'c1', '1.0.1');

    await bundle(packages, { ...config, packageSpecificTags: true });

    expect(getJsonData().bundledReleases?.map((r) => [r.version, r.tag])).toEqual([
      ['1.0.1', undefined],
      ['1.0.2', 'lib@v1.0.2'],
    ]);
  });

  it('should bundle nothing in a sync release', async () => {
    setVersioningStrategy('sync');
    changelog('app', 'c3', '1.2.0');

    await bundle();

    expect(getJsonData().changelogs[0]?.bundled).toBeUndefined();
    expect(getJsonData().bundledReleases).toBeUndefined();
  });

  it('should leave out a shared package, whose changes are project-wide', async () => {
    changelog('app', 'c3', '1.2.0');
    const covered = { id: 'c4', type: 'fix', description: 'commits in c2..c4', sharedPackage: true };
    vi.mocked(commitParser.readCommitRange).mockResolvedValue(rangeOf([covered]));
    getJsonData().changelogs[0].sharedPackageEntries = [covered];
    getJsonData().sharedEntries = [covered];

    await bundle(packages, { ...config, sharedPackages: ['lib'] });

    expect(getJsonData().changelogs[0]?.bundled).toBeUndefined();
  });

  it('should leave out a shared package in a grouped release, whose changes are also project-wide', async () => {
    setVersioningStrategy('group');
    changelog('app', 'c3', '1.2.0');
    const covered = { id: 'c4', type: 'fix', description: 'commits in c2..c4', sharedPackage: true };
    vi.mocked(commitParser.readCommitRange).mockResolvedValue(rangeOf([covered]));
    getJsonData().changelogs[0].sharedPackageEntries = [covered];
    getJsonData().sharedEntries = [covered];

    await bundle(packages, { ...config, sharedPackages: ['lib'] });

    expect(getJsonData().changelogs[0]?.bundled).toBeUndefined();
  });

  it("should leave out a release that the package's own release in this run already covers", async () => {
    changelog('app', 'c3', '1.2.0');
    changelog('lib', 'c2', '1.1.0');

    await bundle();

    expect(getJsonData().changelogs[0]?.bundled).toEqual([{ packageName: 'lib', versions: ['1.1.0'] }]);
  });

  it("should start a dependency's first recorded release at the newest earlier release of any package, without its tag", async () => {
    tags = ['refs/tags/newdep@v1.0.0'];
    changelog('app', 'c3', '1.2.0');
    vi.mocked(history.recordedReleases).mockResolvedValue(
      new Map([
        ['app', recorded.app],
        ['newdep', [{ version: '1.0.0', at: 'c5' }]],
      ]),
    );

    await bundle([pkg('app', ['newdep']), pkg('newdep')], { ...config, packageSpecificTags: true });

    expect(getJsonData().bundledReleases).toEqual([
      { packageName: 'newdep', version: '1.0.0', entries: [{ type: 'fix', description: 'commits in c3..c5' }] },
    ]);
  });

  it("should range each release from the newest of its package's releases in its history, not the previous version", async () => {
    currents.app = { version: '1.0.0', recorded: true, at: 'c0' };
    changelog('app', 'c0', '1.1.0');
    vi.mocked(history.recordedReleases).mockResolvedValue(
      new Map([
        ['app', [{ version: '1.0.0', at: 'c0' }]],
        [
          'dep',
          [
            { version: '1.0.0', at: 'c1' },
            { version: '1.9.1', at: 'c4' },
            { version: '2.0.0-beta.0', at: 'c2' },
          ],
        ],
      ]),
    );

    await bundle([pkg('app', ['dep']), pkg('dep')]);

    expect(getJsonData().bundledReleases.map((r) => r.entries[0]?.description)).toEqual([
      'commits in c0..c1',
      'commits in c2..c4',
      'commits in c1..c2',
    ]);
  });

  it("should start a primary's first stable release after only prereleases at its latest prerelease", async () => {
    currents.app = { version: '1.0.0-rc.2', recorded: true, at: 'c3' };
    changelog('app', 'c3', '1.0.0');

    await bundle();

    expect(getJsonData().changelogs[0]?.bundled).toEqual([{ packageName: 'lib', versions: ['1.0.2'] }]);
  });

  describe("with a dependency's graduation that has no changes of its own", () => {
    beforeEach(() => {
      vi.mocked(history.recordedReleases).mockResolvedValue(
        new Map([
          [
            'types',
            [
              { version: '2.6.1', at: 'c0' },
              { version: '3.0.0-next.1', at: 'c4' },
              { version: '3.0.0', at: 'c5' },
            ],
          ],
        ]),
      );
      vi.mocked(commitParser.readCommitRange).mockImplementation(async (_dir, range) =>
        rangeOf(range === 'c4..c5' ? [] : [{ type: 'fix', description: `commits in ${range}` }]),
      );
    });
    const list = [pkg('app', ['types']), pkg('types')];

    it('should give a stable primary the graduation too', async () => {
      changelog('app', 'c3', '1.2.0');

      await bundle(list);

      expect(getJsonData().changelogs[0]?.bundled).toEqual([
        { packageName: 'types', versions: ['3.0.0-next.1', '3.0.0'] },
      ]);
      expect(getJsonData().bundledReleases?.find((r) => r.version === '3.0.0')?.entries).toEqual([]);
    });

    it('should give a prerelease primary only the prerelease', async () => {
      changelog('app', 'c3', '1.2.0-next.0');

      await bundle(list);

      expect(getJsonData().changelogs[0]?.bundled).toEqual([{ packageName: 'types', versions: ['3.0.0-next.1'] }]);
    });
  });

  it("should reach back to a graduating primary's last stable release", async () => {
    changelog('svc', 'c0', '2.0.0');

    await bundle([pkg('svc', ['lib']), pkg('lib')], { ...config, primaryPackages: ['svc'] });

    expect(getJsonData().changelogs[0]?.bundled).toEqual([{ packageName: 'lib', versions: ['1.0.1', '1.0.2'] }]);
  });
});
