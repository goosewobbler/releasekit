import { createFakeGit } from '@releasekit/git';
import { describe, expect, it } from 'vitest';
import { recordedReleases } from '../../../src/record/history.js';

const entry = (version: string, at: string) => ({ name: 'lib', version, at });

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

    const releases = await recordedReleases('/ws', git);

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

    expect((await recordedReleases('/ws', git)).get('lib')).toEqual([
      { version: '1.0.0', at: 'a' },
      { version: '1.1.0', at: 'y' },
    ]);
  });
});
