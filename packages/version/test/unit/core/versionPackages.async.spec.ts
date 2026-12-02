import * as fs from 'node:fs';
import type { Package } from '@manypkg/get-packages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cargoHandler from '../../../src/cargo/cargoHandler.js';
import * as commitParser from '../../../src/changelog/commitParser.js';
import * as calculator from '../../../src/core/versionCalculator.js';
import type { PackagesWithRoot } from '../../../src/core/versionEngine.js';
import { versionPackages } from '../../../src/core/versionPackages.js';
import * as gitTags from '../../../src/git/tagsAndBranches.js';
import * as tagVerification from '../../../src/git/tagVerification.js';
import * as packageManagement from '../../../src/package/packageManagement.js';
import * as pubHandler from '../../../src/pub/pubHandler.js';
import type { VersionRecord } from '../../../src/record/recordFile.js';
import type { Config, CurrentVersion } from '../../../src/types.js';
import * as formatting from '../../../src/utils/formatting.js';
import * as jsonOutput from '../../../src/utils/jsonOutput.js';
import * as logging from '../../../src/utils/logging.js';
import { entriesOfRange, rangeOf } from '../../utils/commitRange.js';

let currents: Record<string, CurrentVersion> = {};
let newestAt: string | undefined;
const record = {
  current: (pkg: Package) => currents[pkg.packageJson.name] ?? { version: pkg.packageJson.version, recorded: true },
  newestAt: async () => newestAt,
} as unknown as VersionRecord;

vi.mock('../../../src/package/packageManagement.js');
vi.mock('../../../src/git/tagsAndBranches.js');
vi.mock('../../../src/git/tagVerification.js');
vi.mock('../../../src/utils/logging.js');
vi.mock('../../../src/utils/formatting.js', () => ({
  formatVersionPrefix: vi.fn(),
  formatTag: vi.fn(),
  deriveBaselineTagPrefix: vi.fn(),
}));
vi.mock('../../../src/utils/jsonOutput.js');
vi.mock('../../../src/core/versionCalculator.js');
vi.mock('node:fs');
vi.mock('../../../src/cargo/cargoHandler.js');
vi.mock('../../../src/pub/pubHandler.js');

const ROOT = '/path/to';
const TAG_TEMPLATE = '${prefix}${version}';

function pkg(name: string, version = '1.0.0'): Package {
  return { dir: `${ROOT}/${name}`, packageJson: { name, version } } as Package;
}

const packageA = pkg('package-a');
const packageB = pkg('package-b');
const packageC = pkg('package-c');
const allPackages = [packageA, packageB, packageC];

const baseConfig: Config = {
  sync: false,
  preset: 'conventionalcommits',
  versionPrefix: 'v',
  tagTemplate: TAG_TEMPLATE,
  packages: [],
  commitMessage: 'chore(release): ${version}',
  dryRun: false,
};

function run(config: Partial<Config> = {}, packages: Package[] = allPackages, targets: string[] = []) {
  return versionPackages(
    { ...baseConfig, ...config },
    { root: ROOT, packages, tool: 'pnpm' } as unknown as PackagesWithRoot,
    record,
    targets,
  );
}

function changelogFor(name: string) {
  return vi.mocked(jsonOutput.addChangelogData).mock.calls.find(([data]) => data.packageName === name)?.[0];
}

describe('versionPackages (async)', () => {
  beforeEach(() => {
    currents = {};
    vi.resetAllMocks();
    vi.mocked(cargoHandler.isVersionedCrate).mockReturnValue(true);
    vi.mocked(pubHandler.isReleasablePubspec).mockReturnValue(true);

    // Reachable baseline so changelog ranges resolve to `<tag>..HEAD`; all-history fallback tests override this.
    vi.mocked(tagVerification.verifyTag).mockResolvedValue({ exists: true, reachable: true });
    vi.mocked(gitTags.getLatestTagForPackage).mockResolvedValue('');
    vi.mocked(gitTags.getLatestTag).mockResolvedValue('v1.0.0');
    newestAt = undefined;

    vi.mocked(calculator.calculateVersion).mockResolvedValue('1.1.0');

    vi.mocked(formatting.formatVersionPrefix).mockImplementation((prefix) => prefix);
    vi.mocked(formatting.formatTag).mockImplementation((version, prefix) => `${prefix}${version}`);
    vi.mocked(formatting.deriveBaselineTagPrefix).mockReturnValue(undefined);

    vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith('package.json'));
    vi.mocked(fs.readFileSync).mockImplementation((p) =>
      JSON.stringify(allPackages.find((candidate) => String(p).startsWith(candidate.dir))?.packageJson ?? {}),
    );

    vi.spyOn(commitParser, 'readCommitRange').mockResolvedValue(rangeOf([]));
    vi.spyOn(commitParser, 'changelogEntriesOf').mockImplementation(entriesOfRange);
    vi.spyOn(commitParser, 'uncountedMerges').mockResolvedValue([]);
    vi.spyOn(commitParser, 'recordCommits').mockResolvedValue(new Set());
    vi.mocked(gitTags.inHistory).mockResolvedValue(true);
    vi.spyOn(commitParser, 'extractRepoLevelChangelogEntries').mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('releasing packages', () => {
    it('should record the strategy as async, even for a single package', async () => {
      await run({}, [packageA]);

      expect(jsonOutput.setVersioningStrategy).toHaveBeenCalledWith('async');
    });

    it('should record nothing when there are no packages', async () => {
      await run({}, []);

      expect(jsonOutput.addTag).not.toHaveBeenCalled();
      expect(jsonOutput.setCommitMessage).not.toHaveBeenCalled();
      expect(logging.log).toHaveBeenCalledWith('No packages required a version update.', 'info');
    });

    it('should release every package at its own next version', async () => {
      await run();

      expect(packageManagement.updatePackageVersion).toHaveBeenCalledTimes(3);
      expect(jsonOutput.addTag).toHaveBeenCalledTimes(3);
      expect(jsonOutput.setCommitMessage).toHaveBeenCalledTimes(1);
    });

    it('should bump the package.json and record the tag of a package with a version change', async () => {
      await run({}, [packageA]);

      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/package-a/package.json',
        '1.1.0',
        false,
      );
      expect(jsonOutput.addTag).toHaveBeenCalledWith('v1.1.0');
      expect(jsonOutput.setPackageUpdateTag).toHaveBeenCalledWith('package-a', 'v1.1.0');
      expect(changelogFor('package-a')).toMatchObject({ version: '1.1.0', tag: 'v1.1.0' });
    });

    it('should skip packages in the skip list', async () => {
      await run({ skip: ['package-a'] });

      expect(calculator.calculateVersion).toHaveBeenCalledTimes(2);
      expect(calculator.calculateVersion).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: 'package-a' }),
      );
      expect(packageManagement.updatePackageVersion).not.toHaveBeenCalledWith(
        expect.stringContaining('package-a'),
        expect.any(String),
        expect.anything(),
      );
    });

    it('should release only the targeted packages', async () => {
      await run({}, allPackages, ['package-b']);

      expect(calculator.calculateVersion).toHaveBeenCalledTimes(1);
      expect(jsonOutput.setPackageUpdateTag).toHaveBeenCalledWith('package-b', 'v1.1.0');
      expect(jsonOutput.setPackageUpdateTag).toHaveBeenCalledTimes(1);
    });

    it('should not update anything when no version change is needed', async () => {
      vi.mocked(calculator.calculateVersion).mockResolvedValue('');

      await run();

      expect(packageManagement.updatePackageVersion).not.toHaveBeenCalled();
      expect(jsonOutput.addTag).not.toHaveBeenCalled();
      expect(jsonOutput.setCommitMessage).not.toHaveBeenCalled();
    });

    it('should not tag or log a changelog for a package with no manifest to bump', async () => {
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).startsWith('/path/to/package-a/'));

      await run({ skip: ['package-c'] });

      expect(jsonOutput.setPackageUpdateTag).toHaveBeenCalledWith('package-a', 'v1.1.0');
      expect(changelogFor('package-b')).toBeUndefined();
      expect(jsonOutput.setPackageUpdateTag).not.toHaveBeenCalledWith('package-b', expect.anything());
      // Checked before the changelog is built, so its repo-level entries don't reach sharedEntries.
      expect(commitParser.extractRepoLevelChangelogEntries).not.toHaveBeenCalledWith(
        '/path/to/package-b',
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(logging.log).toHaveBeenCalledWith(
        'Not releasing package-b: it has no manifest releasekit can bump',
        'warning',
      );
    });

    it('should pass the configured release type to the version calculation', async () => {
      await run({ type: 'major' }, [packageA]);

      expect(calculator.calculateVersion).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: 'package-a', type: 'major' }),
      );
    });

    it('should pass dryRun to the manifest update and log what it would release', async () => {
      await run({ dryRun: true }, [packageA]);

      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/package-a/package.json',
        '1.1.0',
        true,
      );
      expect(logging.log).toHaveBeenCalledWith('[DRY RUN] Would release package-a at 1.1.0 (tag: v1.1.0)', 'info');
    });
  });

  describe('commit message', () => {
    it('should fill the template with the released version', async () => {
      await run({ skip: ['package-c'] });

      expect(jsonOutput.setCommitMessage).toHaveBeenCalledWith('chore(release): 1.1.0');
    });

    it('should use a custom template for one package', async () => {
      await run({ commitMessage: 'release: v${version} of packages' }, [packageA]);

      expect(jsonOutput.setCommitMessage).toHaveBeenCalledWith('release: v1.1.0 of packages');
    });

    it('should replace the packageName placeholder for one package', async () => {
      await run({ commitMessage: 'chore: release ${packageName}@${version} [skip-ci]' }, [packageA]);

      expect(jsonOutput.setCommitMessage).toHaveBeenCalledWith('chore: release package-a@1.1.0 [skip-ci]');
    });

    it('should use a custom template for several packages', async () => {
      await run({ commitMessage: 'release: v${version} of package' });

      expect(jsonOutput.setCommitMessage).toHaveBeenCalledWith('release: v1.1.0 of package');
    });

    it('should list the released packages and their shared version by default', async () => {
      await run({ commitMessage: undefined });

      expect(jsonOutput.setCommitMessage).toHaveBeenCalledWith('chore: release package-a, package-b, package-c v1.1.0');
    });
  });

  describe('ranges from the record', () => {
    const released = (version: string, extra: Partial<CurrentVersion> = {}): CurrentVersion => ({
      version,
      recorded: true,
      at: 'abc123',
      ...extra,
    });
    const readRange = (range: string) =>
      expect(commitParser.readCommitRange).toHaveBeenCalledWith(
        packageA.dir,
        range,
        'conventionalcommits',
        expect.anything(),
        expect.anything(),
      );

    beforeEach(() => {
      vi.mocked(formatting.formatTag).mockImplementation((version) => `v${version}`);
    });

    it('should count commits after the one its last release was computed at, reading no tags', async () => {
      currents = { 'package-a': released('1.0.0') };

      await run({}, [packageA]);

      readRange('abc123..HEAD');
      expect(changelogFor('package-a')).toMatchObject({ previousVersion: 'v1.0.0', revisionRange: 'abc123..HEAD' });
      expect(gitTags.getLatestTagForPackage).not.toHaveBeenCalled();
      expect(gitTags.getLatestTag).not.toHaveBeenCalled();
    });

    it('should count a graduation from its last stable release', async () => {
      currents = { 'package-a': released('1.1.0-next.2', { lastStable: { version: '1.0.0', at: 'def456' } }) };
      vi.mocked(calculator.calculateVersion).mockResolvedValue('1.1.0');

      await run({}, [packageA]);

      readRange('def456..HEAD');
      expect(changelogFor('package-a')).toMatchObject({ previousVersion: 'v1.0.0', revisionRange: 'def456..HEAD' });
    });

    it('should count a graduation with no stable release from its whole history', async () => {
      currents = { 'package-a': released('1.1.0-next.2') };
      vi.mocked(calculator.calculateVersion).mockResolvedValue('1.1.0');

      await run({}, [packageA]);

      expect(changelogFor('package-a')).toMatchObject({ previousVersion: 'v1.1.0-next.2', revisionRange: 'HEAD' });
    });

    it('should keep a prerelease on the range since its last prerelease', async () => {
      currents = { 'package-a': released('1.1.0-next.2', { lastStable: { version: '1.0.0', at: 'def456' } }) };
      vi.mocked(calculator.calculateVersion).mockResolvedValue('1.1.0-next.3');

      await run({}, [packageA]);

      expect(changelogFor('package-a')).toMatchObject({
        previousVersion: 'v1.1.0-next.2',
        revisionRange: 'abc123..HEAD',
      });
    });

    it('should count a package with no entry from its whole history, with a warning', async () => {
      currents = { 'package-a': { version: '1.0.0', recorded: false } };

      await run({}, [packageA]);

      readRange('HEAD');
      expect(changelogFor('package-a')).toMatchObject({ previousVersion: null, revisionRange: 'HEAD' });
      expect(logging.log).toHaveBeenCalledWith(
        expect.stringContaining('package-a has no entry in releasekit.versions.json'),
        'warning',
      );
    });

    it("should count a PR preview's commits from its base", async () => {
      currents = { 'package-a': released('1.0.0') };

      await run({ baseRef: 'base789' }, [packageA]);

      expect(changelogFor('package-a')).toMatchObject({ revisionRange: 'base789..HEAD' });
    });
  });

  describe('project-wide entries', () => {
    it("should floor a package's project-wide entries at the newest recorded release when it has no entry", async () => {
      currents = { 'package-a': { version: '1.0.0', recorded: false } };
      newestAt = 'abc999';

      await run({}, [packageA]);

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        'abc999..HEAD',
        'conventionalcommits',
        expect.any(Array),
        expect.any(Array),
        expect.anything(),
      );
    });

    it('should read the whole history for project-wide entries when the record is empty', async () => {
      currents = { 'package-a': { version: '1.0.0', recorded: false } };

      await run({}, [packageA]);

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        'HEAD',
        'conventionalcommits',
        expect.any(Array),
        expect.any(Array),
        expect.anything(),
      );
    });

    it("should keep a PR preview's project-wide entries to its own range, whatever the floor", async () => {
      currents = { 'package-a': { version: '1.0.0', recorded: true, at: 'old111' } };
      newestAt = 'abc999';

      await run({ baseRef: 'base789', sharedChangelogFloor: 'sinceLastRelease' }, [packageA]);

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        'base789..HEAD',
        'conventionalcommits',
        expect.any(Array),
        expect.any(Array),
        expect.anything(),
      );
    });

    it('should floor every package at the newest recorded release under sinceLastRelease', async () => {
      currents = { 'package-a': { version: '1.0.0', recorded: true, at: 'old111' } };
      newestAt = 'abc999';

      await run({ sharedChangelogFloor: 'sinceLastRelease' }, [packageA]);

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        'abc999..HEAD',
        'conventionalcommits',
        expect.any(Array),
        expect.any(Array),
        expect.anything(),
      );
    });

    it('should classify against the full workspace, not the release set, so a non-releasing package does not leak into shared', async () => {
      // package-b isn't releasing, but a commit touching only it is still package-b's, not shared.
      await run(
        {
          allWorkspacePackages: [
            { name: 'package-a', dir: '/path/to/package-a' },
            { name: 'package-b', dir: '/path/to/package-b' },
          ],
        },
        [packageA],
      );

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'conventionalcommits',
        ['/path/to/package-a', '/path/to/package-b'],
        [],
        expect.anything(),
      );
    });

    it('should leave a configured sharedPackages package out of the package dirs, so its commits are repo-level', async () => {
      await run(
        {
          sharedPackages: ['package-b'],
          allWorkspacePackages: [
            { name: 'package-a', dir: '/path/to/package-a' },
            { name: 'package-b', dir: '/path/to/package-b' },
          ],
        },
        [packageA],
      );

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'conventionalcommits',
        ['/path/to/package-a'],
        ['/path/to/package-b'],
        expect.anything(),
      );
    });

    it('should treat no package as shared when sharedPackages is unset — no hardcoded names', async () => {
      await run(
        {
          allWorkspacePackages: [
            { name: '@releasekit/core', dir: '/path/to/core' },
            { name: 'package-a', dir: '/path/to/package-a' },
          ],
        },
        [packageA],
      );

      expect(commitParser.extractRepoLevelChangelogEntries).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        'conventionalcommits',
        ['/path/to/core', '/path/to/package-a'],
        [],
        expect.anything(),
      );
    });

    it('should emit repo-level entries as sharedEntries, not in individual package changelogs', async () => {
      const repoLevelEntry = { type: 'chore', description: 'Update CI workflow' };
      const pkgAEntry = { type: 'added', description: 'New feature in pkg-a' };
      vi.mocked(commitParser.readCommitRange).mockImplementation(async (dir) =>
        rangeOf(dir.includes('package-a') ? [pkgAEntry] : []),
      );
      vi.mocked(commitParser.extractRepoLevelChangelogEntries).mockResolvedValue([repoLevelEntry]);

      await run();

      expect(jsonOutput.setSharedEntries).toHaveBeenCalledWith([repoLevelEntry]);
      for (const [data] of vi.mocked(jsonOutput.addChangelogData).mock.calls) {
        expect(data.entries).not.toContainEqual(repoLevelEntry);
      }
    });

    it('should keep a breaking repo-level entry apart from a non-breaking one with the same subject', async () => {
      const plain = { type: 'fixed', description: 'Reject the old preset' };
      const breaking = { ...plain, breaking: true };
      vi.mocked(commitParser.extractRepoLevelChangelogEntries).mockResolvedValue([plain, breaking]);

      await run();

      expect(jsonOutput.setSharedEntries).toHaveBeenCalledWith([plain, breaking]);
    });
  });

  describe('native manifests', () => {
    const hybridPackage = pkg('hybrid-package', '0.1.0');

    it('should update both package.json and Cargo.toml for hybrid packages', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      await run({}, [hybridPackage]);

      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/hybrid-package/package.json',
        '1.1.0',
        false,
      );
      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/hybrid-package/Cargo.toml',
        '1.1.0',
        false,
        { recordAs: 'hybrid-package' },
      );
    });

    it('should skip package.json but still update Cargo.toml when version.npm.enabled is false', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);

      await run({ npm: { enabled: false } }, [hybridPackage]);

      expect(packageManagement.updatePackageVersion).not.toHaveBeenCalledWith(
        '/path/to/hybrid-package/package.json',
        expect.anything(),
        expect.anything(),
      );
      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/hybrid-package/Cargo.toml',
        '1.1.0',
        false,
        { recordAs: 'hybrid-package' },
      );
    });

    it('should release a Cargo-only package through its Cargo.toml', async () => {
      const rustPackage = pkg('rust-package');
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p).endsWith('Cargo.toml'));

      await run({ cargo: { enabled: true } }, [rustPackage]);

      expect(packageManagement.updatePackageVersion).toHaveBeenCalledTimes(1);
      expect(packageManagement.updatePackageVersion).toHaveBeenCalledWith(
        '/path/to/rust-package/Cargo.toml',
        '1.1.0',
        false,
        { recordAs: 'rust-package' },
      );
      expect(jsonOutput.setPackageUpdateTag).toHaveBeenCalledWith('rust-package', 'v1.1.0');
    });
  });

  describe('custom tag formats', () => {
    it('should use the tagTemplate for tag creation', async () => {
      vi.mocked(formatting.formatTag).mockReturnValue('release/v1.1.0');

      await run({ tagTemplate: 'release/${prefix}${version}' }, [packageA]);

      expect(formatting.formatTag).toHaveBeenCalledWith(
        '1.1.0',
        'v',
        'package-a',
        'release/${prefix}${version}',
        false,
      );
      expect(jsonOutput.addTag).toHaveBeenCalledWith('release/v1.1.0');
    });

    it('should use the tagTemplate for package-specific tags', async () => {
      vi.mocked(formatting.formatTag).mockImplementation(
        (version, _prefix, packageName) => `${packageName}/v${version}`,
      );

      await run({ tagTemplate: '${packageName}/v${version}', packageSpecificTags: true }, [packageA]);

      expect(jsonOutput.addTag).toHaveBeenCalledWith('package-a/v1.1.0');
    });

    it('should use the formatted versionPrefix in tags', async () => {
      vi.mocked(formatting.formatVersionPrefix).mockReturnValue('ver');

      await run({ versionPrefix: 'ver/' }, [packageA]);

      expect(jsonOutput.addTag).toHaveBeenCalledWith('ver1.1.0');
    });
  });

  describe('range reads', () => {
    it('should fail the run when a range fails to read', async () => {
      vi.mocked(commitParser.readCommitRange).mockRejectedValue(new Error('git log failed'));

      await expect(run()).rejects.toThrow('git log failed');
    });
  });
});
