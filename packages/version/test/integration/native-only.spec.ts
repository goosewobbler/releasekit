/**
 * Runs the built CLI against temp git repos with no package.json, configured with the Rust and Dart quickstarts.
 * Requires `pnpm build` in @releasekit/version first.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeCliCommand, readVersionOutput, runVersionJson } from '../utils/cli.js';
import { createConventionalCommit, initGitRepo } from '../utils/git.js';
import { cleanupTempDir } from '../utils/tempFixture.js';

let tempDir: string;

function write(relativePath: string, content: string) {
  mkdirSync(dirname(join(tempDir, relativePath)), { recursive: true });
  writeFileSync(join(tempDir, relativePath), content);
}

function quickstartConfig(doc: string, heading: string): string {
  const markdown = readFileSync(resolve(__dirname, '../../../../docs', doc), 'utf-8');
  const section = markdown.slice(markdown.indexOf(`## ${heading}`));
  const block = /```json\n([\s\S]*?)```/.exec(section);
  if (!block) {
    throw new Error(`No JSON block under "${heading}" in ${doc}`);
  }
  return block[1];
}

function relativeFiles(files: string[] = []) {
  const root = realpathSync(tempDir);
  return files.map((file) => relative(root, resolve(root, file)));
}

function addWorktree() {
  execFileSync('git', ['worktree', 'add', '-q', '--detach', '.claude/worktrees/x'], { cwd: tempDir });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'rk-native-only-'));
});

afterEach(() => {
  cleanupTempDir(tempDir);
});

describe('Rust-only repo', () => {
  beforeEach(() => {
    write('releasekit.config.json', quickstartConfig('rust.md', 'Quickstart — Rust-only repo'));
  });

  it('should version every crate of a Cargo workspace', () => {
    write('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\nresolver = "2"\n');
    write('crates/core/Cargo.toml', '[package]\nname = "rk-core"\nversion = "0.1.0"\nedition = "2021"\n');
    write('crates/cli/Cargo.toml', '[package]\nname = "rk-cli"\nversion = "0.1.0"\nedition = "2021"\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'feat', 'add feature');

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion, relativeFiles(u.files)])).toEqual([
      ['rk-cli', '0.2.0', ['crates/cli/Cargo.toml']],
      ['rk-core', '0.2.0', ['crates/core/Cargo.toml']],
    ]);
    expect(output.tags).toEqual(['v0.2.0']);
  });

  it('should version a single crate at the root', () => {
    write('Cargo.toml', '[package]\nname = "solo"\nversion = "1.0.0"\nedition = "2021"\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'fix', 'fix bug');

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion, relativeFiles(u.files)])).toEqual([
      ['solo', '1.0.1', ['Cargo.toml']],
    ]);
    expect(output.updates[0].isRoot).toBeUndefined();
    expect(output.tags).toEqual(['v1.0.1']);
  });

  it('should leave out the copy of a crate in a linked worktree inside the repo', () => {
    write('Cargo.toml', '[package]\nname = "solo"\nversion = "1.0.0"\nedition = "2021"\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'fix', 'fix bug');
    addWorktree();

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion, relativeFiles(u.files)])).toEqual([
      ['solo', '1.0.1', ['Cargo.toml']],
    ]);
  });

  it.each([
    ['version.packages', { packages: ['rk-core'] }, ''],
    ['--target', {}, '--target rk-core'],
  ])('should leave a root crate that %s leaves out of a sync release unbumped', (_case, version, args) => {
    write('releasekit.config.json', JSON.stringify({ version: { sync: true, cargo: { enabled: true }, ...version } }));
    write('Cargo.toml', '[package]\nname = "rk-app"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["crates/*"]\n');
    write('crates/core/Cargo.toml', '[package]\nname = "rk-core"\nversion = "0.1.0"\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'feat', 'add feature');

    const result = executeCliCommand(`--json ${args}`.trim(), tempDir);

    expect(result.status).toBe(0);
    expect(readVersionOutput(result.stdout).updates.map((u) => [u.packageName, relativeFiles(u.files)])).toEqual([
      ['rk-core', ['crates/core/Cargo.toml']],
    ]);
  });

  it('should skip a member crate that inherits its version, with a warning, and release the rest', () => {
    write('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n\n[workspace.package]\nversion = "0.3.0"\n');
    write('crates/literal/Cargo.toml', '[package]\nname = "literal"\nversion = "0.1.0"\n');
    write('crates/inheriting/Cargo.toml', '[package]\nname = "inheriting"\nversion.workspace = true\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'feat', 'add feature');

    const result = executeCliCommand('--json', tempDir);

    expect(result.status).toBe(0);
    expect(readVersionOutput(result.stdout).updates.map((u) => [u.packageName, u.newVersion])).toEqual([
      ['literal', '0.2.0'],
    ]);
    expect(result.stderr).toContain(
      "inheriting at crates/inheriting isn't released as its own package: ReleaseKit doesn't support workspace-inherited versions yet. Give it a literal version to release it.",
    );
  });

  it('should fail when the project directory has no package to version', () => {
    initGitRepo(tempDir);

    const result = executeCliCommand('--json', tempDir, true, { adopt: false });

    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).errors).toEqual([expect.objectContaining({ code: 'PACKAGES_NOT_FOUND' })]);
  });
});

describe('Repository URL', () => {
  const crate = '[package]\nname = "solo"\nversion = "1.0.0"\n';

  function repoUrls(): Array<string | null> {
    write('releasekit.config.json', JSON.stringify({ version: { cargo: { enabled: true }, pub: { enabled: true } } }));
    initGitRepo(tempDir);
    execFileSync('git', ['remote', 'add', 'origin', 'https://x-access-token:secret@github.com/org/remote.git'], {
      cwd: tempDir,
    });
    createConventionalCommit(tempDir, 'fix', 'fix bug');
    return runVersionJson(tempDir).changelogs.map((c) => c.repoUrl);
  }

  it("should come from a crate's Cargo.toml", () => {
    write('Cargo.toml', `${crate}repository = "https://github.com/org/crate"\n`);

    expect(repoUrls()).toEqual(['https://github.com/org/crate']);
  });

  it('should come from the workspace manifest a crate inherits it from', () => {
    write(
      'Cargo.toml',
      '[workspace]\nmembers = ["crates/*"]\n\n[workspace.package]\nrepository = "https://github.com/org/ws"\n',
    );
    write('crates/solo/Cargo.toml', `${crate}repository.workspace = true\n`);

    expect(repoUrls()).toEqual(['https://github.com/org/ws']);
  });

  it("should come from a Dart package's pubspec.yaml", () => {
    write('pubspec.yaml', 'name: solo_dart\nversion: 1.2.0\nrepository: https://github.com/org/dart\n');

    expect(repoUrls()).toEqual(['https://github.com/org/dart']);
  });

  it('should fall back to the origin remote, without its credentials', () => {
    write('Cargo.toml', crate);

    expect(repoUrls()).toEqual(['https://github.com/org/remote']);
  });
});

describe('Dart-only repo', () => {
  beforeEach(() => {
    write('releasekit.config.json', quickstartConfig('dart.md', 'Quickstart — Dart-only repo'));
  });

  it('should version a single Dart package at the root', () => {
    write('pubspec.yaml', 'name: solo_dart\nversion: 1.2.0\nenvironment:\n  sdk: ^3.0.0\n');
    write('lib/solo_dart.dart', '// solo\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'feat', 'add feature');

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion, relativeFiles(u.files)])).toEqual([
      ['solo_dart', '1.3.0', ['pubspec.yaml']],
    ]);
    expect(output.updates[0].isRoot).toBeUndefined();
    expect(output.tags).toEqual(['v1.3.0']);
  });

  it('should leave out the copy of a Dart package in a linked worktree inside the repo', () => {
    write('pubspec.yaml', 'name: solo_dart\nversion: 1.2.0\nenvironment:\n  sdk: ^3.0.0\n');
    initGitRepo(tempDir);
    createConventionalCommit(tempDir, 'feat', 'add feature');
    addWorktree();

    const output = runVersionJson(tempDir);

    expect(output.updates.map((u) => [u.packageName, u.newVersion, relativeFiles(u.files)])).toEqual([
      ['solo_dart', '1.3.0', ['pubspec.yaml']],
    ]);
  });
});
