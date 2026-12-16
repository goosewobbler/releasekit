/**
 * Runs the built CLI against a temp git repo.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePackageNotes, type VersionOutput } from '@releasekit/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adoptReleases, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit } from '../utils/git.js';
import { cleanupTempDir } from '../utils/tempFixture.js';
import { createWorkspaceRepo, writeVersionConfig } from '../utils/workspace.js';

let tempDir: string;
let tagDay = 1;

interface PackageSpec {
  dependencies?: string[];
  devDependencies?: string[];
}

const baseConfig = {
  preset: 'angular',
  versionPrefix: 'v',
  sync: false,
  packageSpecificTags: true,
  tagTemplate: '${packageName}/v${version}',
};

function writePackage(name: string, version: string, spec: PackageSpec = {}) {
  const deps = (names: string[] = []) => Object.fromEntries(names.map((n) => [n, 'workspace:*']));
  writeFileSync(
    join(tempDir, 'packages', name, 'package.json'),
    JSON.stringify({
      name,
      version,
      dependencies: deps(spec.dependencies),
      devDependencies: deps(spec.devDependencies),
    }),
  );
}

/** With `recorded` null, the repo has no record yet, as before it adopts one with init. */
function createRepo(
  packages: Record<string, PackageSpec>,
  config: Record<string, unknown>,
  recorded: string[] | null = Object.keys(packages),
) {
  tagDay = 1;
  tempDir = createWorkspaceRepo('rk-bundled-', {
    packages: Object.fromEntries(Object.keys(packages).map((name) => [name, name])),
    version: '1.0.0',
  });
  writeVersionConfig(tempDir, { ...baseConfig, ...config });
  for (const [name, spec] of Object.entries(packages)) {
    writePackage(name, '1.0.0', spec);
  }
  execFileSync('git', ['add', '-A'], { cwd: tempDir });
  execFileSync('git', ['commit', '-qm', 'chore: set up packages'], { cwd: tempDir });
  if (!recorded) {
    return;
  }
  // A repo that has adopted the version record: each `recorded` package's 1.0.0 release is at the setup commit.
  const at = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf8' }).trim();
  const record = Object.fromEntries(recorded.map((name) => [`packages/${name}`, { name, version: '1.0.0', at }]));
  writeFileSync(join(tempDir, 'releasekit.versions.json'), JSON.stringify(record));
  execFileSync('git', ['add', '-A'], { cwd: tempDir });
  execFileSync('git', ['commit', '-qm', 'chore: adopt the version record'], { cwd: tempDir });
}

/** Dated a day apart, so tags created in the same second don't tie on creation time. */
function tag(name: string, version: string) {
  execFileSync('git', ['tag', '-a', '-m', 'release', `${name}/v${version}`], {
    cwd: tempDir,
    env: { ...process.env, GIT_COMMITTER_DATE: `2020-01-${String(tagDay++).padStart(2, '0')}T00:00:00Z` },
  });
}

function change(name: string, type: string, message: string) {
  writeFileSync(join(tempDir, 'packages', name, 'index.js'), `// ${message}\n`);
  createConventionalCommit(tempDir, type, message, undefined, false, [`packages/${name}`]);
}

/** Releases `name` at `version` on its own, as an earlier run would have, recording it in the version record. */
function release(name: string, version: string, spec?: PackageSpec) {
  const at = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf8' }).trim();
  const recordPath = join(tempDir, 'releasekit.versions.json');
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : {};
  writeFileSync(recordPath, JSON.stringify({ ...record, [`packages/${name}`]: { name, version, at } }));
  writePackage(name, version, spec);
  execFileSync('git', ['add', '-A'], { cwd: tempDir });
  execFileSync('git', ['commit', '-qm', `chore: release ${name} v${version}`], { cwd: tempDir });
  tag(name, version);
}

function bundled(output: VersionOutput): Record<string, unknown> {
  return Object.fromEntries(output.changelogs.filter((c) => c.bundled).map((c) => [c.packageName, c.bundled]));
}

function storedReleases(output: VersionOutput): Record<string, string[]> {
  return Object.fromEntries(
    (output.bundledReleases ?? []).map((r) => [`${r.packageName}@${r.version}`, r.entries.map((e) => e.description)]),
  );
}

describe('bundled releases', { timeout: 15_000 }, () => {
  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it("should bundle a group-mate's release in this run, leaving out a member with only a placeholder", () => {
    createRepo(
      { app: {}, plugin: {}, extra: {} },
      {
        primaryPackages: ['app'],
        groups: { svc: { packages: ['app', 'plugin', 'extra'], sync: 'fixed' } },
      },
    );
    for (const name of ['app', 'plugin', 'extra']) {
      tag(name, '1.0.0');
    }
    change('app', 'feat', 'add to app');
    change('plugin', 'fix', 'fix plugin');

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({ app: [{ packageName: 'plugin', versions: ['1.1.0'] }] });
    expect(output.bundledReleases).toBeUndefined();
  });

  describe("with a commit in the primary's own changelog and a group-mate's", () => {
    const changeBoth = () => {
      for (const name of ['app', 'plugin']) {
        writeFileSync(join(tempDir, 'packages', name, 'index.js'), '// handle empty input\n');
      }
      createConventionalCommit(tempDir, 'fix', 'handle empty input', undefined, false, [
        'packages/app',
        'packages/plugin',
      ]);
    };

    beforeEach(() => {
      createRepo(
        { app: {}, plugin: {} },
        { primaryPackages: ['app'], groups: { svc: { packages: ['app', 'plugin'], sync: 'fixed' } } },
      );
      tag('app', '1.0.0');
      tag('plugin', '1.0.0');
    });

    it("should leave it out of the group-mate's bundled section", () => {
      changeBoth();
      change('plugin', 'feat', 'add plugin option');

      const output = runVersionJson(tempDir);
      const app = output.changelogs.find((c) => c.packageName === 'app');
      const plugin = output.changelogs.find((c) => c.packageName === 'plugin');

      expect(app?.entries.map((e) => e.description)).toEqual(['handle empty input']);
      expect(plugin?.entries.map((e) => e.id)).toContain(app?.entries[0]?.id);
      expect(bundled(output)).toEqual({ app: [{ packageName: 'plugin', versions: ['1.1.0'] }] });
      expect(
        app && resolvePackageNotes(output, app).bundled.flatMap((p) => p.entries.map((e) => e.description)),
      ).toEqual(['add plugin option']);
    });

    it('should not bundle a group-mate release that holds only the shared commit', () => {
      changeBoth();

      expect(bundled(runVersionJson(tempDir))).toEqual({});
    });
  });

  it("should bundle a dependency's previous release when the dependency releases again in this run", () => {
    createRepo({ app: { dependencies: ['lib'] }, lib: {} }, { primaryPackages: ['app'] });
    tag('app', '1.0.0');
    tag('lib', '1.0.0');
    const setup = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    change('lib', 'fix', 'fix lib');
    const computedAt = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    writeFileSync(
      join(tempDir, 'releasekit.versions.json'),
      JSON.stringify({
        'packages/app': { name: 'app', version: '1.0.0', at: setup },
        'packages/lib': { name: 'lib', version: '1.0.1', at: computedAt },
      }),
    );
    execFileSync('git', ['add', '-A'], { cwd: tempDir });
    release('lib', '1.0.1');
    change('lib', 'fix', 'fix lib again');
    change('app', 'feat', 'add to app');

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({ app: [{ packageName: 'lib', versions: ['1.0.1', '1.0.2'] }] });
  });

  it('should bundle a runtime dependency released on its own since the primary, but not a dev dependency', () => {
    createRepo(
      { app: { dependencies: ['lib'], devDependencies: ['tooling'] }, lib: {}, tooling: {} },
      {
        primaryPackages: ['app'],
      },
    );
    for (const name of ['app', 'lib', 'tooling']) {
      tag(name, '1.0.0');
    }
    change('lib', 'fix', 'fix lib');
    release('lib', '1.0.1');
    change('tooling', 'fix', 'fix tooling');
    release('tooling', '1.0.1');
    change('app', 'feat', 'add to app');

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({ app: [{ packageName: 'lib', versions: ['1.0.1'] }] });
    expect(storedReleases(output)).toEqual({ 'lib@1.0.1': ['fix lib'] });
  });

  it("should give each primary the dependency's releases since its own previous release, storing each once", () => {
    createRepo(
      { app: { dependencies: ['lib'] }, cli: { dependencies: ['lib'] }, lib: {} },
      {
        primaryPackages: ['app', 'cli'],
      },
    );
    for (const name of ['app', 'cli', 'lib']) {
      tag(name, '1.0.0');
    }
    change('lib', 'fix', 'fix lib once');
    release('lib', '1.0.1');
    change('app', 'feat', 'add to app');
    release('app', '1.1.0', { dependencies: ['lib'] });
    change('lib', 'fix', 'fix lib twice');
    release('lib', '1.0.2');
    change('app', 'fix', 'fix app');
    change('cli', 'fix', 'fix cli');

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({
      app: [{ packageName: 'lib', versions: ['1.0.2'] }],
      cli: [{ packageName: 'lib', versions: ['1.0.1', '1.0.2'] }],
    });
    expect(storedReleases(output)).toEqual({ 'lib@1.0.1': ['fix lib once'], 'lib@1.0.2': ['fix lib twice'] });
  });

  it("should keep a shared dependency's changes that the primary's project-wide block does not cover", () => {
    createRepo(
      { app: { dependencies: ['core'] }, core: {}, utils: {} },
      {
        primaryPackages: ['app'],
        sharedPackages: ['core'],
        groups: { svc: { packages: ['app', 'core'], sync: 'fixed' } },
      },
    );
    for (const name of ['app', 'core', 'utils']) {
      tag(name, '1.0.0');
    }
    change('core', 'fix', 'fix shared core');
    writeFileSync(join(tempDir, 'packages', 'core', 'index.js'), '// fix core and utils\n');
    writeFileSync(join(tempDir, 'packages', 'utils', 'index.js'), '// fix core and utils\n');
    createConventionalCommit(tempDir, 'fix', 'fix core and utils', undefined, false, [
      'packages/core',
      'packages/utils',
    ]);

    const output = runVersionJson(tempDir);
    const app = output.changelogs.find((c) => c.packageName === 'app');

    expect(app?.sharedPackageEntries?.map((e) => e.description)).toEqual(['fix shared core']);
    expect(output.sharedEntries?.map((e) => e.description)).toEqual(['fix shared core']);
    expect(bundled(output)).toEqual({ app: [{ packageName: 'core', versions: ['1.0.1'] }] });
  });

  it('should not bundle another primary', () => {
    createRepo({ app: { dependencies: ['cli'] }, cli: {} }, { primaryPackages: ['app', 'cli'] });
    tag('app', '1.0.0');
    tag('cli', '1.0.0');
    change('cli', 'fix', 'fix cli');
    release('cli', '1.0.1');
    change('app', 'feat', 'add to app');

    expect(bundled(runVersionJson(tempDir))).toEqual({});
  });

  it("should bundle a dependency's last release from before the record on the first release after init", () => {
    createRepo({ app: { dependencies: ['lib'] }, lib: {} }, { primaryPackages: ['app'] }, null);
    tag('app', '1.0.0');
    change('lib', 'fix', 'fix lib');
    writePackage('lib', '1.1.0');
    execFileSync('git', ['commit', '-qam', 'chore: release lib v1.1.0'], { cwd: tempDir });
    tag('lib', '1.1.0');
    change('app', 'feat', 'add to app');
    adoptReleases(tempDir);

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({ app: [{ packageName: 'lib', versions: ['1.1.0'] }] });
    expect(storedReleases(output)).toEqual({ 'lib@1.1.0': ['fix lib'] });
  });

  it.each([
    ["a primary's first release", {}],
    ['a sync release', { sync: true, packageSpecificTags: false, tagTemplate: 'v${version}' }],
  ])('should bundle nothing for %s', (_, config) => {
    createRepo({ app: { dependencies: ['lib'] }, lib: {} }, { primaryPackages: ['app'], ...config }, ['lib']);
    tag('lib', '1.0.0');
    change('lib', 'fix', 'fix lib');
    change('app', 'feat', 'add to app');

    const output = runVersionJson(tempDir);

    expect(bundled(output)).toEqual({});
    expect(output.bundledReleases).toBeUndefined();
  });
});
