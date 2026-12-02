import { createFakeGit } from '@releasekit/git';
import { describe, expect, it } from 'vitest';
import { recordedReleases } from '../../../src/record/history.js';

const entry = (version: string, at: string, name = 'lib') => ({ name, version, at });

describe('recordedReleases', () => {
  it("should list each package's releases oldest first, once each", async () => {
    const git = createFakeGit({
      // Newest first, as git log prints them.
      commits: { '*': 'r4\nr3\nr2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.0', 'a') }),
        'r2:releasekit.versions.json': JSON.stringify({ lib: entry('1.1.0', 'x') }),
        'r3:releasekit.versions.json': JSON.stringify({ lib: entry('1.2.0', 'z') }),
        'r4:releasekit.versions.json': JSON.stringify({ lib: entry('1.2.0', 'z') }),
      },
    });

    const releases = await recordedReleases('/ws', { lib: entry('1.2.0', 'z') }, git);

    expect(releases.get('lib')).toEqual([
      { version: '1.0.0', at: 'a' },
      { version: '1.1.0', at: 'x' },
      { version: '1.2.0', at: 'z' },
    ]);
  });

  it("should replace a release's commit when a later record corrects it", async () => {
    const git = createFakeGit({
      commits: { '*': 'r3\nr2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.0', 'a') }),
        'r2:releasekit.versions.json': JSON.stringify({ lib: entry('1.1.0', 'x') }),
        'r3:releasekit.versions.json': JSON.stringify({ lib: entry('1.1.0', 'y') }),
      },
    });

    expect((await recordedReleases('/ws', { lib: entry('1.1.0', 'y') }, git)).get('lib')).toEqual([
      { version: '1.0.0', at: 'a' },
      { version: '1.1.0', at: 'y' },
    ]);
  });

  it('should replace a release renumbered at the same commit', async () => {
    const git = createFakeGit({
      commits: { '*': 'r2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.3.0', 'x') }),
        'r2:releasekit.versions.json': JSON.stringify({ lib: entry('1.2.1', 'x') }),
      },
    });

    expect((await recordedReleases('/ws', { lib: entry('1.2.1', 'x') }, git)).get('lib')).toEqual([
      { version: '1.2.1', at: 'x' },
    ]);
  });

  it("should add the run's own record, seeded entries included, and order each package's releases by version", async () => {
    const git = createFakeGit({
      commits: { '*': 'r1\n' },
      files: { 'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.1.0', 'y') }) },
    });

    expect(await recordedReleases('/ws', { lib: entry('1.0.5', 'm'), app: entry('2.0.0', 't', 'app') }, git)).toEqual(
      new Map([
        [
          'lib',
          [
            { version: '1.0.5', at: 'm' },
            { version: '1.1.0', at: 'y' },
          ],
        ],
        ['app', [{ version: '2.0.0', at: 't' }]],
      ]),
    );
  });

  it('should keep the releases of a package that moved, and keep apart packages that share a name', async () => {
    const git = createFakeGit({
      commits: { '*': 'r2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({
          'packages/d': entry('1.1.0', 'x', 'd'),
          'packages/foo': entry('1.0.0', 'x', 'foo'),
        }),
        'r2:releasekit.versions.json': JSON.stringify({
          'libs/d': entry('1.2.0', 'y', 'd'),
          'packages/foo': entry('1.0.0', 'x', 'foo'),
          'crates/foo': entry('0.3.0', 'y', 'foo'),
        }),
      },
    });
    const latest = {
      'libs/d': entry('1.2.0', 'y', 'd'),
      'packages/foo': entry('1.0.0', 'x', 'foo'),
      'crates/foo': entry('0.3.0', 'y', 'foo'),
    };

    const releases = await recordedReleases('/ws', latest, git);

    expect(releases.get('libs/d')).toEqual([
      { version: '1.1.0', at: 'x' },
      { version: '1.2.0', at: 'y' },
    ]);
    expect(releases.get('packages/foo')).toEqual([{ version: '1.0.0', at: 'x' }]);
    expect(releases.get('crates/foo')).toEqual([{ version: '0.3.0', at: 'y' }]);
  });

  it("should give a path's new package none of the releases of the package it replaced", async () => {
    const git = createFakeGit({
      commits: { '*': 'r1\n' },
      files: { 'r1:releasekit.versions.json': JSON.stringify({ 'packages/core': entry('3.2.0', 'x', 'old-core') }) },
    });

    const releases = await recordedReleases('/ws', { 'packages/core': entry('0.1.0', 'y', 'core') }, git);

    expect(releases.get('packages/core')).toEqual([{ version: '0.1.0', at: 'y' }]);
  });

  it("shouldn't move a deleted package's releases onto a same-named package that already had its own", async () => {
    const git = createFakeGit({
      commits: { '*': 'r1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({
          'packages/foo': entry('1.0.0', 'y', 'foo'),
          'crates/foo': entry('0.3.0', 'y', 'foo'),
        }),
      },
    });

    const releases = await recordedReleases('/ws', { 'packages/foo': entry('1.0.0', 'y', 'foo') }, git);

    expect(releases.get('packages/foo')).toEqual([{ version: '1.0.0', at: 'y' }]);
  });
});
