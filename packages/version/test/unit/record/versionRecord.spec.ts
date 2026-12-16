import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Package } from '@manypkg/get-packages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VersionRecord } from '../../../src/record/recordFile.js';
import { readVersionRecord, recordRelease } from '../../../src/record/versionRecord.js';
import type { Config } from '../../../src/types.js';

describe('version record', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rk-record-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const file = () => join(root, 'releasekit.versions.json');
  const pkg = (name: string, dir: string) => ({ dir: join(root, dir), packageJson: { name } }) as unknown as Package;

  describe('readVersionRecord', () => {
    it('should keep fields it does not know', () => {
      writeFileSync(
        file(),
        JSON.stringify({ 'packages/a': { name: 'a', version: '1.0.0', at: 'sha', channel: 'next' } }),
      );

      expect(readVersionRecord(root)).toEqual({
        'packages/a': { name: 'a', version: '1.0.0', at: 'sha', channel: 'next' },
      });
    });

    it('should fail naming the malformed field', () => {
      writeFileSync(file(), JSON.stringify({ 'packages/a': { name: 'a', version: '1.0.0' } }));

      expect(() => readVersionRecord(root)).toThrow('releasekit.versions.json is malformed at "packages/a.at"');
    });

    it('should reject a version with a tag prefix', () => {
      writeFileSync(file(), JSON.stringify({ 'packages/a': { name: 'a', version: 'v1.0.0', at: 'sha' } }));

      expect(() => readVersionRecord(root)).toThrow('releasekit.versions.json is malformed at "packages/a.version"');
    });

    it('should keep a version with build metadata, as a pubspec carries it', () => {
      writeFileSync(file(), JSON.stringify({ 'packages/a': { name: 'a', version: '1.2.3+4', at: 'sha' } }));

      expect(readVersionRecord(root)['packages/a'].version).toBe('1.2.3+4');
    });
  });

  describe('recordRelease', () => {
    it.each([
      ['a stable previous release', { name: 'a', version: '1.0.0', at: 's' }, { version: '1.0.0', at: 's' }],
      [
        "a prerelease's last stable release",
        { name: 'a', version: '1.1.0-next.0', at: 'p', lastStable: { version: '1.0.0', at: 's' } },
        { version: '1.0.0', at: 's' },
      ],
    ])('should give a prerelease %s as its last stable release', (_case, previous, lastStable) => {
      expect(recordRelease(previous, 'a', '1.1.0-next.1', 'q')).toEqual({
        name: 'a',
        version: '1.1.0-next.1',
        at: 'q',
        lastStable,
      });
    });

    it('should drop the last stable release on a stable release', () => {
      const previous = { name: 'a', version: '1.1.0-next.1', at: 'q', lastStable: { version: '1.0.0', at: 's' } };

      expect(recordRelease(previous, 'a', '1.1.0', 'r')).toEqual({ name: 'a', version: '1.1.0', at: 'r' });
    });
  });

  describe('VersionRecord', () => {
    const packages = () => [pkg('a', 'packages/a'), pkg('b', 'packages/b')];

    it('should update an existing record, keeping entries a release leaves alone and skipping non-packages', () => {
      writeFileSync(file(), JSON.stringify({ 'packages/b': { name: 'b', version: '2.0.0', at: 'old' } }));
      const released = new Map([
        ['a', '1.1.0'],
        ['monorepo', '1.1.0'],
      ]);

      VersionRecord.open(root, 'head').saveReleases(released, packages(), false);

      expect(JSON.parse(readFileSync(file(), 'utf-8'))).toEqual({
        'packages/a': { name: 'a', version: '1.1.0', at: 'head' },
        'packages/b': { name: 'b', version: '2.0.0', at: 'old' },
      });
    });

    it("should fail naming releasekit init when the file doesn't exist", () => {
      expect(() => VersionRecord.open(root, 'head')).toThrow(
        'This project has no releasekit.versions.json. Run releasekit init',
      );
    });

    it('should write nothing when nothing was released', () => {
      writeFileSync(file(), '{}');

      VersionRecord.open(root, 'head').saveReleases(new Map(), packages(), false);

      expect(readFileSync(file(), 'utf-8')).toBe('{}');
    });

    it("should remove an entry whose name another package's entry already holds, rather than move it", () => {
      writeFileSync(
        file(),
        JSON.stringify({
          'packages/old-a': { name: 'a', version: '1.0.0', at: 'old' },
          'packages/a': { name: 'a', version: '2.0.0', at: 'new' },
        }),
      );
      const record = VersionRecord.open(root, 'head');

      expect(record.reconcile(packages())).toEqual([]);
      record.saveReleases(new Map([['b', '1.0.0']]), packages(), false);
      expect(Object.keys(JSON.parse(readFileSync(file(), 'utf-8')))).toEqual(['packages/a', 'packages/b']);
    });
  });

  describe('current versions without an entry', () => {
    beforeEach(() => writeFileSync(file(), '{}'));

    const manifests = (dir: string, files: Record<string, string>) => {
      mkdirSync(join(root, dir), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(root, dir, name), content);
      }
      return pkg(dir, dir);
    };

    it("should start a package from its first enabled ecosystem's manifest", () => {
      const hybrid = manifests('hybrid', {
        'package.json': JSON.stringify({ name: 'hybrid', version: '1.0.0' }),
        'Cargo.toml': '[package]\nname = "hybrid"\nversion = "2.0.0"\n',
      });
      const config = { npm: { enabled: false } } as Config;

      expect(VersionRecord.open(root, 'head').current(hybrid, config)).toEqual({ version: '2.0.0', recorded: false });
    });

    it('should start a group with no entries from the highest of its manifest versions, else 0.1.0', async () => {
      const a = manifests('a', { 'package.json': JSON.stringify({ name: 'a', version: '1.2.0' }) });
      const b = manifests('b', { 'package.json': JSON.stringify({ name: 'b', version: '1.10.0' }) });
      const unversioned = manifests('c', { 'package.json': JSON.stringify({ name: 'c' }) });
      const record = VersionRecord.open(root, 'head');

      expect(await record.groupCurrent([a, b], {} as Config)).toEqual({ version: '1.10.0', recorded: false });
      expect(await record.groupCurrent([unversioned], {} as Config)).toEqual({ version: '0.1.0', recorded: false });
    });
  });

  describe('git checks', () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf-8' }).trim();

    beforeEach(() => {
      vi.stubEnv('GIT_CONFIG_GLOBAL', devNull);
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      git('init', '-q', '-b', 'main');
      git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("should fail when a prerelease's last stable commit isn't in the history of HEAD", async () => {
      const head = git('rev-parse', 'HEAD');
      const missing = '0'.repeat(40);
      writeFileSync(
        file(),
        JSON.stringify({
          'packages/a': { name: 'a', version: '1.1.0-next.0', at: head, lastStable: { version: '1.0.0', at: missing } },
        }),
      );

      await expect(VersionRecord.open(root, head).assertAncestors()).rejects.toThrow(`a (packages/a) at ${missing}`);
    });

    it("should keep a group's last stable release recorded at a short commit", async () => {
      const first = git('rev-parse', '--short', 'HEAD');
      git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'next');
      const second = git('rev-parse', '--short', 'HEAD');
      writeFileSync(
        file(),
        JSON.stringify({
          'packages/a': { name: 'a', version: '1.1.0-next.0', at: second, lastStable: { version: '1.0.0', at: first } },
          'packages/b': { name: 'b', version: '1.0.1', at: second },
        }),
      );

      const current = await VersionRecord.open(root, 'head').groupCurrent(
        [pkg('a', 'packages/a'), pkg('b', 'packages/b')],
        {} as Config,
      );

      expect(current.lastStable).toEqual({ version: '1.0.1', at: second });
    });
  });
});
