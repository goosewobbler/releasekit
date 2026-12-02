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
      files: { 'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.5', 'm') }) },
    });

    expect(await recordedReleases('/ws', { lib: entry('1.1.0', 'y'), app: entry('2.0.0', 't', 'app') }, git)).toEqual(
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

  it("should include an entry's last stable release", async () => {
    const git = createFakeGit({ commits: { '*': '' } });
    const seeded = { ...entry('2.0.0-next.1', 'n'), lastStable: { version: '1.5.0', at: 's' } };

    expect((await recordedReleases('/ws', { lib: seeded }, git)).get('lib')).toEqual([
      { version: '1.5.0', at: 's' },
      { version: '2.0.0-next.1', at: 'n' },
    ]);
  });

  it('should drop a refused release once the record is restored, though it is recomputed at another commit', async () => {
    const git = createFakeGit({
      commits: { '*': 'r3\nr2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.0', 'a') }),
        'r2:releasekit.versions.json': JSON.stringify({ lib: entry('2.0.0', 'x') }),
        'r3:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.0', 'a') }),
      },
    });

    expect((await recordedReleases('/ws', { lib: entry('1.1.0', 'y') }, git)).get('lib')).toEqual([
      { version: '1.0.0', at: 'a' },
      { version: '1.1.0', at: 'y' },
    ]);
  });

  it("should keep a package's releases when a maintenance branch's lower release merges in", async () => {
    const git = createFakeGit({
      commits: { '*': 'r3\nr2\nr1\n' },
      files: {
        'r1:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.0', 'a') }),
        'r2:releasekit.versions.json': JSON.stringify({ lib: entry('2.0.0-beta.0', 'b') }),
        'r3:releasekit.versions.json': JSON.stringify({ lib: entry('1.0.1', 'm') }),
      },
    });

    expect((await recordedReleases('/ws', { lib: entry('2.0.0-beta.1', 'c') }, git)).get('lib')).toEqual([
      { version: '1.0.0', at: 'a' },
      { version: '1.0.1', at: 'm' },
      { version: '2.0.0-beta.0', at: 'b' },
      { version: '2.0.0-beta.1', at: 'c' },
    ]);
  });
});
