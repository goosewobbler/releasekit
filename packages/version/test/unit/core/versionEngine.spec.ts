import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cwd as mockCwd } from 'node:process';
import { getPackagesSync } from '@manypkg/get-packages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VersionEngine } from '../../../src/core/versionEngine.js';
import { planGroupReleases, versionPackages } from '../../../src/core/versionPackages.js';
import { VersionError } from '../../../src/errors/versionError.js';
import type { Config, VersionRunOptions } from '../../../src/types.js';
import { log } from '../../../src/utils/logging.js';

vi.mock('@manypkg/get-packages');
vi.mock('../../../src/core/versionPackages.js');
vi.mock('../../../src/utils/logging.js');

vi.mock('node:process', () => ({
  cwd: vi.fn().mockReturnValue('/test/workspace'),
}));

describe('Version Engine', () => {
  const mockPackages = {
    root: '/test/workspace',
    rootDir: '/test/workspace',
    tool: 'pnpm' as any,
    packages: [
      {
        dir: '/test/workspace/packages/a',
        relativeDir: 'packages/a',
        packageJson: { name: 'package-a', version: '1.0.0' },
      },
      {
        dir: '/test/workspace/packages/b',
        relativeDir: 'packages/b',
        packageJson: { name: 'package-b', version: '1.0.0' },
      },
    ],
  };

  const defaultConfig: Partial<Config> = {
    preset: 'conventionalcommits',
    sync: true,
    versionPrefix: 'v',
    tagTemplate: '${' + 'packageName}@${' + 'prefix}${' + 'version}',
    packages: [],
  };

  beforeEach(() => {
    vi.resetAllMocks();

    vi.mocked(mockCwd, { partial: true }).mockReturnValue('/test/workspace');

    vi.mocked(versionPackages).mockResolvedValue(undefined);

    vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(mockPackages);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function effectiveConfig(config: Config, runOptions?: VersionRunOptions): Promise<Config | undefined> {
    await new VersionEngine(config, runOptions).run(mockPackages);
    return vi.mocked(versionPackages).mock.calls[0]?.[0];
  }

  describe('Constructor', () => {
    it('should throw if no config is provided', () => {
      expect(() => new VersionEngine(undefined as unknown as Config)).toThrow('Configuration is required');
    });

    it('should pass the config to versionPackages', async () => {
      await new VersionEngine(defaultConfig as Config).run(mockPackages);

      expect(versionPackages).toHaveBeenCalledWith(
        defaultConfig,
        mockPackages,
        expect.anything(),
        [],
        expect.anything(),
      );
    });

    it('should not mutate the caller config when runOptions are provided', () => {
      const config: Config = { ...defaultConfig } as Config;
      new VersionEngine(config, { bump: 'major', dryRun: true, targets: ['pkg-a'] });

      expect(config.type).toBeUndefined();
      expect(config.dryRun).toBeUndefined();
      expect(config.packages).toEqual([]);
    });

    it('should apply bump, dryRun and targets from runOptions (targets stored separately, not in config)', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, {
        bump: 'minor',
        dryRun: true,
        targets: ['pkg-a', 'pkg-b'],
      });

      expect(effective).toEqual(expect.objectContaining({ type: 'minor', dryRun: true, packages: [] }));
    });

    it('should apply prerelease string identifier from runOptions', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { prerelease: 'beta' });

      expect(effective).toEqual(expect.objectContaining({ prereleaseIdentifier: 'beta', isPrerelease: true }));
    });

    it('should use configured identifier when prerelease: true', async () => {
      const configWithAlpha = { ...defaultConfig, prereleaseIdentifier: 'alpha' } as Config;
      const effective = await effectiveConfig(configWithAlpha, { prerelease: true });

      expect(effective).toEqual(expect.objectContaining({ prereleaseIdentifier: 'alpha', isPrerelease: true }));
    });

    it('should default to "next" when prerelease: true and no configured identifier', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { prerelease: true });

      expect(effective).toEqual(expect.objectContaining({ prereleaseIdentifier: 'next', isPrerelease: true }));
    });

    it('should apply stable from runOptions as stableOnly on effective config', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { stable: true });

      expect(effective).toEqual(expect.objectContaining({ stableOnly: true }));
    });

    it('should propagate baseRef from runOptions to effective config', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { baseRef: 'abc1234def' });

      expect(effective).toEqual(expect.objectContaining({ baseRef: 'abc1234def' }));
    });

    it('should not set baseRef when runOptions does not include it', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { bump: 'minor' });

      expect(effective).toEqual(expect.not.objectContaining({ baseRef: expect.anything() }));
    });

    it('should fold prereleaseScope into isPrerelease + prereleaseScope on effective config', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { prereleaseScope: ['@scope/a'] });

      expect(effective).toEqual(
        expect.objectContaining({ isPrerelease: true, prereleaseScope: ['@scope/a'], prereleaseIdentifier: 'next' }),
      );
    });

    it('should keep the configured identifier when folding prereleaseScope', async () => {
      const configWithAlpha = { ...defaultConfig, prereleaseIdentifier: 'alpha' } as Config;
      const effective = await effectiveConfig(configWithAlpha, { prereleaseScope: ['@scope/a'] });

      expect(effective).toEqual(
        expect.objectContaining({ isPrerelease: true, prereleaseScope: ['@scope/a'], prereleaseIdentifier: 'alpha' }),
      );
    });

    it('should drop prereleaseScope when the global prerelease flag is also set — global wins', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, {
        prerelease: true,
        prereleaseScope: ['@scope/a'],
      });

      // The key is absent, not undefined, and `objectContaining({ prereleaseScope: undefined })` would require it.
      expect(effective?.isPrerelease).toBe(true);
      expect(effective?.prereleaseScope).toBeUndefined();
    });

    it('should fold graduate into stableOnly + graduateScope on effective config', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { graduate: ['@scope/a'] });

      expect(effective).toEqual(expect.objectContaining({ stableOnly: true, graduateScope: ['@scope/a'] }));
    });

    it('should drop graduate when the global stable flag is also set - global wins', async () => {
      const effective = await effectiveConfig(defaultConfig as Config, { stable: true, graduate: ['@scope/a'] });

      expect(effective?.stableOnly).toBe(true);
      expect(effective?.graduateScope).toBeUndefined();
    });
  });

  describe('getWorkspacePackages', () => {
    it('should return all packages when no packages filter is specified', async () => {
      const engine = new VersionEngine(defaultConfig as Config);
      const result = await engine.getWorkspacePackages();

      expect(result).toEqual(mockPackages);
      expect(getPackagesSync).toHaveBeenCalledWith('/test/workspace');
    });

    it('should discover from an explicit workspaceRoot instead of process cwd', async () => {
      // The standing-PR primary-package resolver passes its own root; falling back to process.cwd() could
      // match a different workspace.
      const engine = new VersionEngine(defaultConfig as Config);
      await engine.getWorkspacePackages('/custom/root');

      expect(getPackagesSync).toHaveBeenCalledWith('/custom/root');
    });

    it('should filter packages based on packages config', async () => {
      const config = {
        ...defaultConfig,
        packages: ['package-a'],
      };
      const engine = new VersionEngine(config as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(1);
      expect(result.packages[0].packageJson.name).toBe('package-a');
    });

    it('should resolve path patterns like "./" to root package name', async () => {
      const mockPackagesWithRoot = {
        root: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace',
            packageJson: { name: 'root-package', version: '1.0.0' },
          },
          {
            dir: '/test/workspace/packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
        ],
      };

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(mockPackagesWithRoot);

      const config = {
        ...defaultConfig,
        packages: ['./'],
      };
      const engine = new VersionEngine(config as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(1);
      expect(result.packages[0].packageJson.name).toBe('root-package');
      expect(log).toHaveBeenCalledWith('Filtered 2 workspace packages to 1 based on packages config', 'info');
    });

    it('should resolve path patterns like "." to root package name', async () => {
      const mockPackagesWithRoot = {
        root: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace',
            packageJson: { name: 'root-package', version: '1.0.0' },
          },
          {
            dir: '/test/workspace/packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
        ],
      };

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(mockPackagesWithRoot);

      const config = {
        ...defaultConfig,
        packages: ['.'],
      };
      const engine = new VersionEngine(config as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(1);
      expect(result.packages[0].packageJson.name).toBe('root-package');
      expect(log).toHaveBeenCalledWith('Filtered 2 workspace packages to 1 based on packages config', 'info');
    });

    it('should cache workspace packages for subsequent calls', async () => {
      const engine = new VersionEngine(defaultConfig as Config);
      await engine.getWorkspacePackages();
      await engine.getWorkspacePackages();

      expect(getPackagesSync).toHaveBeenCalledTimes(1);
    });

    it('should release from a workspace it is given without discovering one', async () => {
      const workspace = { root: '/given', discovered: [], candidates: [], releasable: mockPackages.packages };
      const result = await new VersionEngine(
        defaultConfig as Config,
        { exclude: ['package-b'] },
        workspace,
      ).getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name)).toEqual(['package-a']);
      expect(result.root).toBe('/given');
      expect(getPackagesSync).not.toHaveBeenCalled();
    });

    it('should drop excluded packages from the release set as the final filter', async () => {
      const engine = new VersionEngine(defaultConfig as Config, { exclude: ['package-b'] });
      const result = await engine.getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name)).toEqual(['package-a']);
      expect(log).toHaveBeenCalledWith('Exclude filter: 2 → 1 packages', 'info');
    });

    it('should leave the release set untouched when exclude is empty', async () => {
      const engine = new VersionEngine(defaultConfig as Config, { exclude: [] });
      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(2);
    });

    it('should handle missing root property by setting it to cwd', async () => {
      const mockPackagesWithoutRoot = {
        packages: [
          {
            dir: '/test/workspace/packages/a',
            relativeDir: 'packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
        ],
        rootDir: '/test/workspace',
        tool: 'pnpm' as any,
      };

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(mockPackagesWithoutRoot as any);

      const engine = new VersionEngine(defaultConfig as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.root).toBe('/test/workspace');
      expect(log).toHaveBeenCalledWith('Discovered 1 NPM, 0 Rust, and 0 Dart packages (1 total)', 'info');
    });

    it('should throw error when getPackagesSync fails', async () => {
      const error = new Error('Failed to get packages');
      vi.mocked(getPackagesSync, { partial: true }).mockImplementation(() => {
        throw error;
      });

      const engine = new VersionEngine(defaultConfig as Config);

      await expect(engine.getWorkspacePackages()).rejects.toThrow(VersionError);
      expect(log).toHaveBeenCalledWith('Failed to get packages information: Failed to get packages', 'error');
    });

    it('should log filtering results when packages config is specified', async () => {
      const mockPackagesForFiltering = {
        root: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace/packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
          {
            dir: '/test/workspace/packages/b',
            packageJson: { name: 'package-b', version: '1.0.0' },
          },
        ],
      };

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(mockPackagesForFiltering);

      const config = {
        ...defaultConfig,
        packages: ['package-a'],
      };
      const engine = new VersionEngine(config as Config);
      await engine.getWorkspacePackages();

      expect(log).toHaveBeenCalledWith('Filtered 2 workspace packages to 1 based on packages config', 'info');
    });

    it('should warn when no packages match the specified patterns', async () => {
      const config = {
        ...defaultConfig,
        packages: ['non-existent-package'],
      };
      const engine = new VersionEngine(config as Config);
      await engine.getWorkspacePackages();

      expect(log).toHaveBeenCalledWith(
        'Warning: No packages matched the specified patterns in config.packages',
        'warning',
      );
    });

    it('should apply runtime targets as secondary filter when config.packages is set', async () => {
      const configWithPackages = { ...defaultConfig, packages: ['package-a', 'package-b'] } as Config;
      const engine = new VersionEngine(configWithPackages, { targets: ['package-b'] });

      const mockPkgA = {
        packageJson: { name: 'package-a', version: '1.0.0' },
        dir: '/workspace/a',
        relativeDir: 'a',
      } as Package;
      const mockPkgB = {
        packageJson: { name: 'package-b', version: '1.0.0' },
        dir: '/workspace/b',
        relativeDir: 'b',
      } as Package;

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue({
        packages: [mockPkgA, mockPkgB],
        root: '/workspace',
        tool: 'pnpm' as any,
        rootDir: '/workspace',
      });

      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(1);
      expect(result.packages[0].packageJson.name).toBe('package-b');
      expect(log).toHaveBeenCalledWith('Runtime targets filter: 2 → 1 packages', 'info');
    });

    it('should NOT pre-filter by runtime targets when version groups are configured', async () => {
      // Group-aware target expansion happens in the group strategy; pre-filtering here would
      // prune non-targeted members of a fixed group and silently split it.
      const configWithGroups = {
        ...defaultConfig,
        sync: false,
        groups: { native: { packages: ['@wdio/native-*'], sync: 'fixed' as const } },
      } as Config;
      const engine = new VersionEngine(configWithGroups, { targets: ['@wdio/native-core'] });

      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue({
        packages: [
          { packageJson: { name: '@wdio/native-core', version: '2.3.0' }, dir: '/ws/core', relativeDir: 'core' },
          { packageJson: { name: '@wdio/native-utils', version: '2.3.0' }, dir: '/ws/utils', relativeDir: 'utils' },
        ],
        root: '/ws',
        tool: 'pnpm' as any,
        rootDir: '/ws',
      });

      const result = await engine.getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name).sort()).toEqual([
        '@wdio/native-core',
        '@wdio/native-utils',
      ]);
    });

    it('should exclude private npm packages from the release set by default', async () => {
      // A private package can't be published to any registry, so it never belongs in the release set.
      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue({
        root: '/test/workspace',
        tool: 'pnpm' as any,
        rootDir: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace/packages/a',
            relativeDir: 'packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
          {
            dir: '/test/workspace/apps/example',
            relativeDir: 'apps/example',
            packageJson: { name: 'example-app', version: '1.0.0', private: true },
          },
        ],
      });

      const engine = new VersionEngine(defaultConfig as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name)).toEqual(['package-a']);
      expect(log).toHaveBeenCalledWith(
        'Skipping private npm package example-app: package.json "private": true',
        'debug',
      );
    });

    it('should include private npm packages when includePrivate is true', async () => {
      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue({
        root: '/test/workspace',
        tool: 'pnpm' as any,
        rootDir: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace/packages/a',
            relativeDir: 'packages/a',
            packageJson: { name: 'package-a', version: '1.0.0' },
          },
          {
            dir: '/test/workspace/apps/example',
            relativeDir: 'apps/example',
            packageJson: { name: 'example-app', version: '1.0.0', private: true },
          },
        ],
      });

      const engine = new VersionEngine({ ...defaultConfig, includePrivate: true } as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name).sort()).toEqual(['example-app', 'package-a']);
    });
  });

  describe('--include-prerequisites', () => {
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-engine-prerequisites-'));
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    // On disk because the dependency graph only reads the manifests of packages that have one.
    const workspace = (deps: Record<string, string[]>) => ({
      root,
      rootDir: root,
      tool: 'pnpm' as any,
      packages: Object.entries(deps).map(([name, names]) => {
        const dir = path.join(root, name);
        const packageJson = {
          name,
          version: '1.0.0',
          dependencies: Object.fromEntries(names.map((dep) => [dep, 'workspace:*'])),
        };
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(packageJson));
        return { dir, relativeDir: name, packageJson };
      }),
    });

    it('should release the changed dependencies of a target', async () => {
      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(workspace({ app: ['lib'], lib: [], other: [] }));
      const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config, {
        targets: ['app'],
        includePrerequisites: true,
      });

      await engine.run(await engine.getWorkspacePackages());

      expect(vi.mocked(versionPackages).mock.calls[0]?.[3]).toEqual(['app', 'lib']);
      expect(log).toHaveBeenCalledWith('Prerequisites: releasing 2 package(s); override scoped to [app].', 'info');
    });

    it("should release the changed dependencies of a prerequisite's group-mate", async () => {
      vi.mocked(getPackagesSync, { partial: true }).mockReturnValue(
        workspace({ app: ['lib'], lib: [], util: ['base'], base: [] }),
      );
      vi.mocked(planGroupReleases).mockResolvedValue(['lib', 'util']);
      const engine = new VersionEngine(
        {
          ...defaultConfig,
          sync: false,
          groups: { libs: { packages: ['lib', 'util'], sync: 'fixed' } },
        } as Config,
        { targets: ['app'], includePrerequisites: true },
      );

      await engine.run(await engine.getWorkspacePackages());

      expect(new Set(vi.mocked(versionPackages).mock.calls[0]?.[3])).toEqual(new Set(['app', 'lib', 'base']));
      expect(log).toHaveBeenCalledWith('Prerequisites: releasing 4 package(s); override scoped to [app].', 'info');
      expect(
        vi.mocked(log).mock.calls.filter(([message]) => message.startsWith('Prerequisites: releasing')),
      ).toHaveLength(1);
    });
  });

  describe('Run method', () => {
    it('should get workspace packages and call versionPackages', async () => {
      const engine = new VersionEngine(defaultConfig as Config);
      await engine.run(mockPackages);
      expect(versionPackages).toHaveBeenCalledWith(
        expect.anything(),
        mockPackages,
        expect.anything(),
        [],
        expect.anything(),
      );
    });

    it('should pass targets to versionPackages', async () => {
      const engine = new VersionEngine(defaultConfig as Config);
      const targets = ['package-a'];
      await engine.run(mockPackages, targets);
      expect(versionPackages).toHaveBeenCalledWith(
        expect.anything(),
        mockPackages,
        expect.anything(),
        targets,
        expect.anything(),
      );
    });

    it('should propagate errors thrown by versionPackages', async () => {
      vi.mocked(versionPackages).mockRejectedValue(new Error('Versioning failed'));
      const engine = new VersionEngine(defaultConfig as Config);
      await expect(engine.run(mockPackages)).rejects.toThrow('Versioning failed');
      expect(log).toHaveBeenCalledWith('Version engine failed: Versioning failed', 'error');
    });

    it('should cache workspace packages for subsequent calls', async () => {
      const engine = new VersionEngine(defaultConfig as Config);
      await engine.getWorkspacePackages();
      await engine.getWorkspacePackages();

      expect(getPackagesSync).toHaveBeenCalledTimes(1);
    });

    it('should handle error if getPackagesSync throws', async () => {
      const error = new Error('Failed to get packages');
      vi.mocked(getPackagesSync, { partial: true }).mockImplementation(() => {
        throw error;
      });

      const engine = new VersionEngine(defaultConfig as Config);

      await expect(engine.getWorkspacePackages()).rejects.toThrow(VersionError);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Failed to get packages information'), 'error');
    });

    it('should pass every discovered package to versionPackages', async () => {
      const engine = new VersionEngine(defaultConfig as Config, { exclude: ['package-b'] });
      const workspace = await engine.getWorkspacePackages();
      await engine.run(workspace);

      expect(workspace.packages.map((p) => p.packageJson.name)).toEqual(['package-a']);
      expect(versionPackages).toHaveBeenCalledWith(
        expect.anything(),
        workspace,
        expect.anything(),
        [],
        expect.objectContaining({ candidates: mockPackages.packages }),
      );
    });
  });

  describe('Package discovery', () => {
    /** Writes `files` under a temp root that discovery runs from, then removes it. */
    async function inWorkspace(files: Record<string, string>, run: (root: string) => Promise<void>) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-discovery-'));
      try {
        for (const [file, content] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          fs.writeFileSync(path.join(root, file), content);
        }
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(root);
        await run(root);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }

    const crate = (name: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\n`;

    it('should discover pure Rust packages with Cargo.toml only', async () => {
      await inWorkspace({ 'packages/test-rust-package/Cargo.toml': crate('test-rust-package') }, async (root) => {
        vi.mocked(getPackagesSync).mockReturnValue({ root, packages: [] });

        const result = await new VersionEngine({ ...defaultConfig, sync: false } as Config).getWorkspacePackages();

        expect(result.packages).toHaveLength(1);
        expect(result.packages[0].packageJson).toEqual({ name: 'test-rust-package', version: '0.1.0' });
        expect(result.packages[0].dir).toBe(path.join(root, 'packages/test-rust-package'));
      });
    });

    it('should merge NPM and Rust packages without duplicates', async () => {
      await inWorkspace(
        { 'packages/pure-rust/Cargo.toml': crate('pure-rust-package'), 'packages/hybrid/Cargo.toml': crate('hybrid') },
        async (root) => {
          const hybrid = path.join(root, 'packages/hybrid');
          fs.writeFileSync(path.join(hybrid, 'package.json'), '{}');
          vi.mocked(getPackagesSync).mockReturnValue({
            root,
            packages: [{ dir: hybrid, packageJson: { name: 'hybrid-package', version: '1.0.0' } }],
          });

          const result = await new VersionEngine({ ...defaultConfig, sync: false } as Config).getWorkspacePackages();

          expect(result.packages.map((p) => p.packageJson.name).sort()).toEqual([
            'hybrid-package',
            'pure-rust-package',
          ]);
        },
      );
    });

    it('should skip Rust packages in build directories', async () => {
      await inWorkspace({ 'target/debug/build/Cargo.toml': crate('built') }, async (root) => {
        vi.mocked(getPackagesSync).mockReturnValue({ root, packages: [] });

        const result = await new VersionEngine({ ...defaultConfig, sync: false } as Config).getWorkspacePackages();

        expect(result.packages).toHaveLength(0);
      });
    });

    it('should merge pure Dart/Flutter packages alongside npm and Rust', async () => {
      await inWorkspace(
        {
          'crates/rusty/Cargo.toml': crate('rusty'),
          'packages/darty/pubspec.yaml': 'name: darty\nversion: 1.2.3\n',
        },
        async (root) => {
          vi.mocked(getPackagesSync).mockReturnValue({
            root,
            packages: [{ dir: path.join(root, 'packages/npmy'), packageJson: { name: 'npmy', version: '1.0.0' } }],
          });

          const result = await new VersionEngine({ ...defaultConfig, sync: false } as Config).getWorkspacePackages();

          expect(result.packages.map((p) => p.packageJson.name).sort()).toEqual(['darty', 'npmy', 'rusty']);
        },
      );
    });

    it('should discover a pubspec-only package from the filesystem (no package.json)', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-discovery-'));
      try {
        const pkgDir = path.join(tmp, 'packages', 'flutter_pkg');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'pubspec.yaml'), 'name: flutter_pkg\nversion: 2.5.0\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        const dart = result.packages.find((p) => p.packageJson.name === 'flutter_pkg');
        expect(dart).toBeDefined();
        expect(dart?.packageJson.version).toBe('2.5.0');
        expect(dart?.dir).toBe(pkgDir);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should skip a versionless pubspec (workspace root / app manifest)', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-noversion-'));
      try {
        const pkgDir = path.join(tmp, 'packages', 'no_version');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'pubspec.yaml'), 'name: no_version\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'no_version')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should skip a pub package with publish_to: none', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-private-'));
      try {
        const pkgDir = path.join(tmp, 'packages', 'private_pkg');
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(pkgDir, 'pubspec.yaml'), 'name: private_pkg\nversion: 1.0.0\npublish_to: none\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'private_pkg')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should skip a Cargo crate with publish = false', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cargo-nopublish-'));
      try {
        const crateDir = path.join(tmp, 'crates', 'private_crate');
        fs.mkdirSync(crateDir, { recursive: true });
        fs.writeFileSync(
          path.join(crateDir, 'Cargo.toml'),
          '[package]\nname = "private_crate"\nversion = "1.0.0"\npublish = false\n',
        );
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'private_crate')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should skip a Cargo crate with publish = []', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cargo-nopublish-arr-'));
      try {
        const crateDir = path.join(tmp, 'crates', 'private_crate');
        fs.mkdirSync(crateDir, { recursive: true });
        fs.writeFileSync(
          path.join(crateDir, 'Cargo.toml'),
          '[package]\nname = "private_crate"\nversion = "1.0.0"\npublish = []\n',
        );
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'private_crate')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should exclude Cargo crates outside workspace members when a workspace root Cargo.toml exists', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cargo-workspace-'));
      try {
        fs.writeFileSync(path.join(tmp, 'Cargo.toml'), '[workspace]\nmembers = ["crates/member"]\n');
        const memberDir = path.join(tmp, 'crates', 'member');
        fs.mkdirSync(memberDir, { recursive: true });
        fs.writeFileSync(path.join(memberDir, 'Cargo.toml'), '[package]\nname = "member_crate"\nversion = "0.1.0"\n');
        const fixtureDir = path.join(tmp, 'fixtures', 'test_crate');
        fs.mkdirSync(fixtureDir, { recursive: true });
        fs.writeFileSync(path.join(fixtureDir, 'Cargo.toml'), '[package]\nname = "fixture_crate"\nversion = "0.1.0"\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'member_crate')).toBeDefined();
        expect(result.packages.find((p) => p.packageJson.name === 'fixture_crate')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should include a workspace root crate that also carries [package] even when workspace members are declared', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cargo-root-pkg-'));
      try {
        fs.writeFileSync(
          path.join(tmp, 'Cargo.toml'),
          '[workspace]\nmembers = ["crates/member"]\n\n[package]\nname = "root_crate"\nversion = "2.0.0"\n',
        );
        const memberDir = path.join(tmp, 'crates', 'member');
        fs.mkdirSync(memberDir, { recursive: true });
        fs.writeFileSync(path.join(memberDir, 'Cargo.toml'), '[package]\nname = "member_crate"\nversion = "0.1.0"\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'root_crate')).toBeDefined();
        expect(result.packages.find((p) => p.packageJson.name === 'member_crate')).toBeDefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should exclude pub packages outside pnpm workspace globs when pnpm-workspace.yaml exists', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-workspace-'));
      try {
        fs.writeFileSync(path.join(tmp, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
        const memberDir = path.join(tmp, 'packages', 'flutter_member');
        fs.mkdirSync(memberDir, { recursive: true });
        fs.writeFileSync(path.join(memberDir, 'pubspec.yaml'), 'name: flutter_member\nversion: 1.0.0\n');
        const fixtureDir = path.join(tmp, 'fixtures', 'flutter_fixture');
        fs.mkdirSync(fixtureDir, { recursive: true });
        fs.writeFileSync(path.join(fixtureDir, 'pubspec.yaml'), 'name: flutter_fixture\nversion: 0.0.1\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === 'flutter_member')).toBeDefined();
        expect(result.packages.find((p) => p.packageJson.name === 'flutter_fixture')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should honour ./-prefixed and negated pnpm workspace globs for pub packages', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-workspace-'));
      try {
        fs.writeFileSync(
          path.join(tmp, 'pnpm-workspace.yaml'),
          'packages:\n  - "./packages/*"\n  - "!packages/excluded"\n',
        );
        const pubspecs = {
          'packages/flutter_member': 'flutter_member',
          'packages/excluded': 'excluded',
          'tools/dart_gen': 'outside_globs',
        };
        for (const [dir, name] of Object.entries(pubspecs)) {
          fs.mkdirSync(path.join(tmp, dir), { recursive: true });
          fs.writeFileSync(path.join(tmp, dir, 'pubspec.yaml'), `name: ${name}\nversion: 1.0.0\n`);
        }
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.map((p) => p.packageJson.name)).toEqual(['flutter_member']);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should not discover crates when version.cargo.enabled is false', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cargo-disabled-'));
      try {
        const crateDir = path.join(tmp, 'crates', 'core');
        fs.mkdirSync(crateDir, { recursive: true });
        fs.writeFileSync(path.join(crateDir, 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false, cargo: { enabled: false } } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages).toEqual([]);
        // Still listed, so a commit in its directory isn't read as repo-level.
        await engine.run(result);
        const workspace = vi.mocked(versionPackages).mock.calls[0]?.[4];
        expect(workspace?.discovered.map((p) => [p.packageJson.name, p.dir])).toEqual([['core', crateDir]]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should not discover Dart packages when version.pub.enabled is false', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-pub-disabled-'));
      try {
        const memberDir = path.join(tmp, 'packages', 'flutter_member');
        fs.mkdirSync(memberDir, { recursive: true });
        fs.writeFileSync(path.join(memberDir, 'pubspec.yaml'), 'name: flutter_member\nversion: 1.0.0\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({ root: tmp, packages: [] });

        const engine = new VersionEngine({ ...defaultConfig, sync: false, pub: { enabled: false } } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages).toEqual([]);
        await engine.run(result);
        const workspace = vi.mocked(versionPackages).mock.calls[0]?.[4];
        expect(workspace?.discovered.map((p) => [p.packageJson.name, p.dir])).toEqual([['flutter_member', memberDir]]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should include a pure Rust package when explicitly named in config.packages', async () => {
      await inWorkspace({ 'crates/my-crate/Cargo.toml': crate('my-crate') }, async (root) => {
        vi.mocked(getPackagesSync).mockReturnValue({ root, packages: [] });

        const result = await new VersionEngine({
          ...defaultConfig,
          packages: ['my-crate'],
        } as Config).getWorkspacePackages();

        expect(result.packages.map((p) => p.packageJson.name)).toEqual(['my-crate']);
      });
    });

    it('should include a private npm package when explicitly named in config.packages', async () => {
      vi.mocked(getPackagesSync).mockReturnValue({
        root: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace/packages/private-pkg',
            relativeDir: 'packages/private-pkg',
            packageJson: { name: '@test/private-pkg', version: '0.1.0', private: true },
          },
        ],
      });

      const config = { ...defaultConfig, packages: ['@test/private-pkg'] } as Config;
      const engine = new VersionEngine(config);

      const result = await engine.getWorkspacePackages();

      expect(result.packages).toHaveLength(1);
      expect(result.packages[0].packageJson.name).toBe('@test/private-pkg');
    });

    it.each(['packages/private-pkg', './packages/private-pkg', 'packages/private-pkg/'])(
      'should include a private npm package listed by its exact directory %s',
      async (entry) => {
        vi.mocked(getPackagesSync).mockReturnValue({
          root: '/test/workspace',
          packages: [
            {
              dir: '/test/workspace/packages/private-pkg',
              relativeDir: 'packages/private-pkg',
              packageJson: { name: '@test/private-pkg', version: '0.1.0', private: true },
            },
          ],
        });

        const engine = new VersionEngine({ ...defaultConfig, packages: [entry] } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.map((p) => p.packageJson.name)).toEqual(['@test/private-pkg']);
      },
    );

    it.each(['@test/*', 'packages/*'])(
      'should skip a private npm package matched only by the glob %s in version.packages',
      async (glob) => {
        vi.mocked(getPackagesSync).mockReturnValue({
          root: '/test/workspace',
          packages: [
            {
              dir: '/test/workspace/packages/private-pkg',
              relativeDir: 'packages/private-pkg',
              packageJson: { name: '@test/private-pkg', version: '0.1.0', private: true },
            },
          ],
        });

        const engine = new VersionEngine({ ...defaultConfig, packages: [glob] } as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === '@test/private-pkg')).toBeUndefined();
      },
    );

    it('should warn naming each private package that version.packages matched but the private filter skipped', async () => {
      vi.mocked(getPackagesSync).mockReturnValue({
        root: '/test/workspace',
        packages: [
          {
            dir: '/test/workspace/packages/public-pkg',
            relativeDir: 'packages/public-pkg',
            packageJson: { name: '@test/public-pkg', version: '0.1.0' },
          },
          {
            dir: '/test/workspace/packages/private-a',
            relativeDir: 'packages/private-a',
            packageJson: { name: '@test/private-a', version: '0.1.0', private: true },
          },
          {
            dir: '/test/workspace/packages/private-b',
            relativeDir: 'packages/private-b',
            packageJson: { name: '@test/private-b', version: '0.1.0', private: true },
          },
        ],
      });

      const engine = new VersionEngine({ ...defaultConfig, packages: ['packages/*'] } as Config);
      const result = await engine.getWorkspacePackages();

      expect(result.packages.map((p) => p.packageJson.name)).toEqual(['@test/public-pkg']);
      expect(log).toHaveBeenCalledWith('Filtered 3 workspace packages to 3 based on packages config', 'info');
      expect(log).toHaveBeenCalledWith(
        'Skipping private packages matched by version.packages: @test/private-a, @test/private-b. ' +
          'Set version.includePrivate: true, or list each one in version.packages by its exact name or directory path.',
        'info',
      );
      expect(log).not.toHaveBeenCalledWith(
        'Warning: No packages matched the specified patterns in config.packages',
        'warning',
      );
    });

    it('should keep a private hybrid whose Cargo.toml is still publishable', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-priv-hybrid-pub-'));
      try {
        const dir = path.join(tmp, 'packages', 'x');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: '@test/x', version: '1.0.0', private: true }),
        );
        fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\nversion = "1.0.0"\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({
          root: tmp,
          packages: [
            { dir, relativeDir: 'packages/x', packageJson: { name: '@test/x', version: '1.0.0', private: true } },
          ],
        });

        // npm `private` only suppresses the npm publish.
        const engine = new VersionEngine(defaultConfig as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === '@test/x')).toBeDefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it.each([
      ['a releasable pubspec', 'name: x\nversion: 1.0.0\n', true],
      ['a versionless pubspec', 'name: x\npublish_to: https://pub.example.com\n', false],
      ['an unparseable pubspec', 'name: x\nversion: [unclosed\n', false],
    ])('should keep a private hybrid with %s only if the pubspec is releasable', async (_label, pubspec, kept) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-priv-hybrid-dart-'));
      try {
        const dir = path.join(tmp, 'packages', 'x');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: '@test/x', version: '1.0.0', private: true }),
        );
        fs.writeFileSync(path.join(dir, 'pubspec.yaml'), pubspec);
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({
          root: tmp,
          packages: [
            { dir, relativeDir: 'packages/x', packageJson: { name: '@test/x', version: '1.0.0', private: true } },
          ],
        });

        const engine = new VersionEngine(defaultConfig as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.some((p) => p.packageJson.name === '@test/x')).toBe(kept);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('should skip a private hybrid whose Cargo.toml is publish = false', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-priv-hybrid-nopub-'));
      try {
        const dir = path.join(tmp, 'packages', 'x');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({ name: '@test/x', version: '1.0.0', private: true }),
        );
        fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\nversion = "1.0.0"\npublish = false\n');
        vi.mocked(mockCwd, { partial: true }).mockReturnValue(tmp);
        vi.mocked(getPackagesSync).mockReturnValue({
          root: tmp,
          packages: [
            { dir, relativeDir: 'packages/x', packageJson: { name: '@test/x', version: '1.0.0', private: true } },
          ],
        });

        const engine = new VersionEngine(defaultConfig as Config);
        const result = await engine.getWorkspacePackages();

        expect(result.packages.find((p) => p.packageJson.name === '@test/x')).toBeUndefined();
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});
