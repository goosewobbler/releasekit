import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Change,
  renderBundledBlocks,
  renderChangelogBlock,
  resolvePackageNotes,
  sharedPackageEntriesOf,
  unlistedEntries,
} from '../../src/changelogBlock.js';

describe('renderChangelogBlock', () => {
  it("should put the entries' sections one level under the heading, Breaking first", () => {
    const entries = [
      { type: 'fix', description: 'Fix A' },
      { type: 'feat', description: 'Drop B', breaking: true },
    ];

    expect(renderChangelogBlock('Project-wide changes', 3, entries, 'link', null)).toBe(
      '### Project-wide changes\n\n#### Breaking\n\n- Drop B\n\n#### Fixed\n\n- Fix A',
    );
  });
});

describe('sharedPackageEntriesOf', () => {
  const fix = { type: 'fix', description: 'Fix core', sharedPackage: true };

  it("should take a changelog's recorded shared-package entries over the run's", () => {
    expect(sharedPackageEntriesOf({ entries: [], sharedPackageEntries: [] }, [fix])).toEqual([]);
  });

  it('should pick from the run when an older manifest records none, leaving out what the package lists itself', () => {
    const listed = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'Fix listed', sharedPackage: true };
    const repoLevel = { type: 'ci', description: 'Pin runner' };

    expect(sharedPackageEntriesOf({ entries: [{ id: 'aaaaaaaaaaaa' }] }, [fix, listed, repoLevel])).toEqual([fix]);
  });
});

describe('resolvePackageNotes', () => {
  type Entry = { id?: string; type: string; description: string; sharedPackage?: boolean };
  type Bundled = { packageName: string; versions: string[] };
  const notesOf = (
    releases: { packageName: string; version: string; entries: Entry[] }[],
    bundled: Bundled[],
    projectWide: Entry[] = [],
  ) => {
    const app = { packageName: 'app', version: '1.0.0', entries: [], sharedPackageEntries: projectWide, bundled };
    return resolvePackageNotes({ changelogs: [app], bundledReleases: releases }, app);
  };

  it('should drop covered entries and versions, keeping mixed-scope changes and their actual versions', () => {
    const covered = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'Fix shared core', sharedPackage: true };
    const mixed = { type: 'fix', description: 'Fix core and utils' };
    const bundled = [{ packageName: 'core', versions: ['1.0.1', '1.0.2'] }];
    const releases = [
      { packageName: 'core', version: '1.0.1', entries: [covered, mixed] },
      { packageName: 'core', version: '1.0.2', entries: [covered] },
    ];

    expect(notesOf(releases, bundled).bundled).toEqual([
      {
        packageName: 'core',
        firstVersion: '1.0.1',
        version: '1.0.2',
        entries: [covered, mixed, covered],
      },
    ]);
    expect(notesOf(releases, bundled, [covered])).toEqual({
      projectWide: [covered],
      bundled: [{ packageName: 'core', version: '1.0.1', entries: [mixed] }],
    });
    expect(notesOf(releases, [{ packageName: 'core', versions: ['1.0.2'] }], [covered]).bundled).toEqual([]);
  });

  it("should take an older manifest's project-wide entries from its run", () => {
    const covered = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'Fix shared core', sharedPackage: true };
    const mixed = { type: 'fix', description: 'Fix core and utils' };
    const app = {
      packageName: 'app',
      version: '1.0.0',
      entries: [],
      bundled: [{ packageName: 'core', versions: ['1.0.1'] }],
    };
    const core = { packageName: 'core', version: '1.0.1', entries: [covered, mixed] };

    expect(resolvePackageNotes({ changelogs: [app, core], sharedEntries: [covered] }, app)).toEqual({
      projectWide: [covered],
      bundled: [{ packageName: 'core', version: '1.0.1', entries: [mixed] }],
    });
  });

  it('should hide an entry assigned to other primaries, keeping one assigned to this primary or to none', () => {
    const entry = (description: string, primaries?: string[]) => ({ type: 'fix', description, primaries });
    const entries = [entry('for cli', ['cli']), entry('for both', ['cli', 'app']), entry('for everyone')];
    const releases = [
      { packageName: 'core', version: '1.0.1', entries },
      { packageName: 'core', version: '1.0.2', entries: [entry('for cli', ['cli'])] },
    ];

    expect(notesOf(releases, [{ packageName: 'core', versions: ['1.0.1', '1.0.2'] }]).bundled).toEqual([
      { packageName: 'core', version: '1.0.1', entries: entries.slice(1) },
    ]);
  });

  it('should drop a version that holds only a placeholder from the range', () => {
    const fix = { type: 'fix', description: 'Fix utils' };
    const releases = [
      { packageName: 'utils', version: '2.0.0', entries: [fix] },
      {
        packageName: 'utils',
        version: '2.0.1',
        entries: [{ type: 'changed', description: 'Update version to 2.0.1' }],
      },
    ];

    expect(notesOf(releases, [{ packageName: 'utils', versions: ['2.0.0', '2.0.1'] }]).bundled).toEqual([
      { packageName: 'utils', version: '2.0.0', entries: [fix] },
    ]);
  });

  it('should list an entry two bundled packages share under the first, dropping a version left with none', () => {
    const shared = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'format the crates' };
    const reworded = { ...shared, description: 'Format the crates' };
    const own = { id: 'bbbbbbbbbbbb', type: 'fix', description: 'fix the plugin' };
    const releases = [
      { packageName: 'plugin', version: '1.1.0', entries: [shared] },
      { packageName: 'webdriver', version: '2.0.0', entries: [reworded] },
      { packageName: 'webdriver', version: '2.0.1', entries: [own] },
      { packageName: 'utils', version: '3.0.0', entries: [reworded] },
    ];
    const bundled = [
      { packageName: 'plugin', versions: ['1.1.0'] },
      { packageName: 'webdriver', versions: ['2.0.0', '2.0.1'] },
      { packageName: 'utils', versions: ['3.0.0'] },
    ];

    expect(notesOf(releases, bundled).bundled).toEqual([
      { packageName: 'plugin', version: '1.1.0', entries: [shared] },
      { packageName: 'webdriver', version: '2.0.1', entries: [own] },
    ]);
  });

  describe('with release links', () => {
    beforeEach(() => {
      vi.stubEnv('GITHUB_REPOSITORY', undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const shared = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'format the crates' };
    const drop = { id: 'bbbbbbbbbbbb', type: 'feat', description: 'drop the old API', breaking: true };
    const app = {
      packageName: 'app',
      version: '2.0.0',
      entries: [],
      bundled: [
        { packageName: '@scope/plugin', versions: ['1.0.0', '1.1.0'] },
        { packageName: 'core', versions: ['3.0.0'] },
      ],
    };
    const bundledReleases = [
      { packageName: '@scope/plugin', version: '1.0.0', tag: '@scope/plugin@v1.0.0', entries: [shared] },
      { packageName: 'core', version: '3.0.0', tag: 'core@v3.0.0', entries: [shared] },
    ];
    const plugin = { packageName: '@scope/plugin', version: '1.1.0', tag: '@scope/plugin@v1.1.0', entries: [drop] };
    const bundledWith = (repoUrl: string | null, releases = bundledReleases) =>
      resolvePackageNotes(
        { changelogs: [app, plugin], bundledReleases: releases },
        { ...app, repoUrl },
        { perPackage: true, skipPackages: ['core'] },
      ).bundled;
    const url = 'https://github.com/o/r/releases/tag/%40scope%2Fplugin%40v';

    it('should link a package with its own releases, keeping its breaking entries and leaving shared ones to a full section', () => {
      expect(bundledWith('https://github.com/o/r')).toEqual([
        {
          packageName: '@scope/plugin',
          firstVersion: '1.0.0',
          version: '1.1.0',
          releases: [
            { version: '1.0.0', url: `${url}1.0.0` },
            { version: '1.1.0', url: `${url}1.1.0` },
          ],
          entries: [drop],
          linkedEntries: [shared],
        },
        { packageName: 'core', version: '3.0.0', entries: [shared] },
      ]);
      expect(renderBundledBlocks(bundledWith('https://github.com/o/r'), 3, 'link', null)[0]).toBe(
        `### @scope/plugin 1.0.0 → 1.1.0\n\nRelease notes: [1.0.0](${url}1.0.0), [1.1.0](${url}1.1.0)\n\n` +
          '#### Breaking\n\n- drop the old API',
      );
    });

    it.each([
      ['a repository that is not on GitHub', 'https://gitlab.com/o/r', bundledReleases],
      ['no repository', null, bundledReleases],
      ['a version with no recorded tag', 'https://github.com/o/r', bundledReleases.map(({ tag: _, ...r }) => r)],
      [
        "a tag that only contains the package's name",
        'https://github.com/o/r',
        bundledReleases.map((r) => ({ ...r, tag: `myplugin-v${r.version}` })),
      ],
    ])('should bundle in full with %s', (_, repoUrl, releases) => {
      expect(bundledWith(repoUrl, releases)).toEqual([
        { packageName: '@scope/plugin', firstVersion: '1.0.0', version: '1.1.0', entries: [shared, drop] },
      ]);
    });
  });

  describe('with prereleases', () => {
    const entry = (version: string) => ({ id: `id-${version}`, type: 'fix', description: `Fix ${version}` });
    const bundledFor = (primaryVersion: string, versions: string[], empty: string[] = []) => {
      const app = {
        packageName: 'app',
        version: primaryVersion,
        entries: [],
        bundled: [{ packageName: 'types', versions }],
      };
      const bundledReleases = versions.map((version) => ({
        packageName: 'types',
        version,
        entries: empty.includes(version) ? [] : [entry(version)],
      }));
      return resolvePackageNotes({ changelogs: [app], bundledReleases }, app).bundled.map((p) => ({
        versions: [p.firstVersion, p.version].filter(Boolean),
        entries: p.entries.map((e) => e.description),
      }));
    };

    it.each<[string, string, string[], string[], string[]]>([
      ['the graduation', '2.0.0', ['3.0.0-next.1', '3.0.0-next.3', '3.0.0'], ['3.0.0'], ['3.0.0']],
      ['each graduation', '2.0.0', ['2.7.0-next.0', '2.7.0', '3.0.0-next.1', '3.0.0'], [], ['2.7.0', '3.0.0']],
      ['a prerelease that never graduated', '2.0.0', ['3.0.0', '3.1.0-next.0'], [], ['3.0.0', '3.1.0-next.0']],
      [
        'every prerelease, for a prerelease primary',
        '2.0.0-next.4',
        ['3.0.0-next.1', '3.0.0'],
        ['3.0.0'],
        ['3.0.0-next.1'],
      ],
    ])('should name %s', (_, primaryVersion, versions, empty, shown) => {
      expect(bundledFor(primaryVersion, versions, empty)).toEqual([
        { versions: shown, entries: versions.filter((v) => !empty.includes(v)).map((v) => `Fix ${v}`) },
      ]);
    });
  });

  it('should hide a bundled entry with a project-wide id in any bundle and show one that only matches its content', () => {
    const projectWide = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'handle empty input', sharedPackage: true };
    const enhanced = { id: 'aaaaaaaaaaaa', type: 'fix', description: 'Handle empty input in the parser' };
    const lookalike = { id: 'bbbbbbbbbbbb', type: 'fix', description: 'handle empty input', sharedPackage: true };
    const bundled = [
      { packageName: 'core', versions: ['1.0.1'] },
      { packageName: 'utils', versions: ['2.0.0'] },
    ];
    const releases = [
      { packageName: 'core', version: '1.0.1', entries: [enhanced, lookalike] },
      { packageName: 'utils', version: '2.0.0', entries: [enhanced] },
    ];

    expect(notesOf(releases, bundled, [projectWide]).bundled).toEqual([
      { packageName: 'core', version: '1.0.1', entries: [lookalike] },
    ]);
  });
});

describe("resolvePackageNotes with the primary's own entries", () => {
  const fix = { type: 'fix', description: 'handle empty input' };
  type Entry = Change & { description: string };
  const notesOf = (own: Entry[], bundledEntries: Entry[]) => {
    const app = {
      packageName: 'app',
      version: '2.0.0',
      entries: own,
      bundled: [{ packageName: 'plugin', versions: ['1.1.0'] }],
    };
    const plugin = { packageName: 'plugin', version: '1.1.0', entries: bundledEntries };
    return resolvePackageNotes({ changelogs: [app, plugin] }, app).bundled;
  };

  it('should hide an entry with the id of one of its own and drop a version left with none', () => {
    const extra = { id: 'cccccccccccc', type: 'feat', description: 'add plugin option' };
    const own = { ...fix, id: 'aaaaaaaaaaaa' };

    expect(notesOf([own], [{ ...own, description: 'Handle empty parser input' }, extra])).toEqual([
      { packageName: 'plugin', version: '1.1.0', entries: [extra] },
    ]);
    expect(notesOf([own], [own])).toEqual([]);
  });

  it('should show an entry that only matches one of its own by content', () => {
    const lookalike = { ...fix, id: 'bbbbbbbbbbbb' };

    expect(notesOf([{ ...fix, id: 'aaaaaaaaaaaa' }], [lookalike])).toEqual([
      { packageName: 'plugin', version: '1.1.0', entries: [lookalike] },
    ]);
    expect(notesOf([fix], [fix])).toEqual([{ packageName: 'plugin', version: '1.1.0', entries: [fix] }]);
  });
});

describe('unlistedEntries', () => {
  const fix = { type: 'fixed', description: 'handle empty input', scope: 'core' };
  const unlisted = (entry: Change, listed: Change[]) => unlistedEntries([entry], listed).length === 1;

  it('should compare by id', () => {
    expect(unlisted({ ...fix, id: 'a' }, [{ ...fix, id: 'b' }])).toBe(true);
    expect(unlisted({ ...fix, id: 'a' }, [{ ...fix, description: 'Reworded', id: 'a' }])).toBe(false);
  });

  it('should match nothing when either entry has no id', () => {
    expect(unlisted({ ...fix, id: 'a' }, [fix])).toBe(true);
    expect(unlisted(fix, [{ ...fix, id: 'a' }])).toBe(true);
    expect(unlisted(fix, [fix])).toBe(true);
  });
});
