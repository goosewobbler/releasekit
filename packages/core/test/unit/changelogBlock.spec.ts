import { describe, expect, it } from 'vitest';
import { renderChangelogBlock, resolveBundled, sharedPackageEntriesOf } from '../../src/changelogBlock.js';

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

describe('resolveBundled', () => {
  it('should drop covered entries and versions, keeping mixed-scope changes and their actual versions', () => {
    const covered = { type: 'fix', description: 'Fix shared core', sharedPackage: true };
    const mixed = { type: 'fix', description: 'Fix core and utils' };
    const bundled = [{ packageName: 'core', versions: ['1.0.1', '1.0.2'] }];
    const releases = [
      { packageName: 'core', version: '1.0.1', entries: [covered, mixed] },
      { packageName: 'core', version: '1.0.2', entries: [covered] },
    ];

    expect(resolveBundled(bundled, releases)).toEqual([
      {
        packageName: 'core',
        firstVersion: '1.0.1',
        version: '1.0.2',
        entries: [covered, mixed, covered],
      },
    ]);
    expect(resolveBundled(bundled, releases, [covered])).toEqual([
      { packageName: 'core', version: '1.0.1', entries: [mixed] },
    ]);
    expect(resolveBundled([{ packageName: 'core', versions: ['1.0.2'] }], releases, [covered])).toEqual([]);
  });
});
