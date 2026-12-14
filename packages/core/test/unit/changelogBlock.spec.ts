import { describe, expect, it } from 'vitest';
import { renderChangelogBlock, resolvePackageNotes, sharedPackageEntriesOf } from '../../src/changelogBlock.js';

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
    const listed = { type: 'fix', description: 'Fix listed', sharedPackage: true };
    const repoLevel = { type: 'ci', description: 'Pin runner' };

    expect(
      sharedPackageEntriesOf({ entries: [{ type: 'fix', description: 'Fix listed' }] }, [fix, listed, repoLevel]),
    ).toEqual([fix]);
  });
});

describe('resolvePackageNotes', () => {
  type Entry = { type: string; description: string; sharedPackage?: boolean };
  type Bundled = { packageName: string; versions: string[]; shared?: boolean };
  const notesOf = (
    releases: { packageName: string; version: string; entries: Entry[] }[],
    bundled: Bundled[],
    projectWide: Entry[] = [],
  ) => {
    const app = { packageName: 'app', version: '1.0.0', entries: [], sharedPackageEntries: projectWide, bundled };
    return resolvePackageNotes({ changelogs: [app], bundledReleases: releases }, app);
  };

  it('should drop covered entries and versions, keeping mixed-scope changes and their actual versions', () => {
    const covered = { type: 'fix', description: 'Fix shared core', sharedPackage: true };
    const mixed = { type: 'fix', description: 'Fix core and utils' };
    const bundled = [{ packageName: 'core', versions: ['1.0.1', '1.0.2'], shared: true }];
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
    expect(notesOf(releases, [{ packageName: 'core', versions: ['1.0.2'], shared: true }], [covered]).bundled).toEqual(
      [],
    );
  });

  it("should hide the project-wide entries an older manifest's run holds", () => {
    const covered = { type: 'fix', description: 'Fix shared core', sharedPackage: true };
    const mixed = { type: 'fix', description: 'Fix core and utils' };
    const app = {
      packageName: 'app',
      version: '1.0.0',
      entries: [],
      bundled: [{ packageName: 'core', versions: ['1.0.1'], shared: true }],
    };
    const core = { packageName: 'core', version: '1.0.1', entries: [covered, mixed] };

    expect(resolvePackageNotes({ changelogs: [app, core], sharedEntries: [covered] }, app)).toEqual({
      projectWide: [covered],
      bundled: [{ packageName: 'core', version: '1.0.1', entries: [mixed] }],
    });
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

  it('should keep distinct entries and never apply shared exclusions to a non-shared bundle', () => {
    const covered = {
      type: 'fix',
      description: 'handle empty input',
      scope: 'core',
      prNumber: '10',
      issueIds: ['#10'],
      sharedPackage: true,
    };
    const distinct = {
      type: 'fix',
      description: 'handle empty input',
      scope: 'utils',
      prNumber: '11',
      issueIds: ['#11'],
      breaking: true,
    };
    const { sharedPackage: _, ...nonShared } = covered;
    const bundled = [
      { packageName: 'core', versions: ['1.0.1'], shared: true },
      { packageName: 'utils', versions: ['2.0.0'] },
    ];
    const releases = [
      { packageName: 'core', version: '1.0.1', entries: [covered, distinct] },
      { packageName: 'utils', version: '2.0.0', entries: [nonShared] },
    ];

    expect(notesOf(releases, bundled, [covered]).bundled).toEqual([
      { packageName: 'core', version: '1.0.1', entries: [distinct] },
      { packageName: 'utils', version: '2.0.0', entries: [nonShared] },
    ]);
  });
});
