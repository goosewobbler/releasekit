import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseInputs } from '../run-action.mjs';
import { getRemoteRefs, verifyTags, verifyVersionCommit } from './mock-git.mjs';
import { runActionLocal } from './run-action-local.mjs';
import {
  cleanupTestProject,
  createBackfillTestProject,
  createMultiRegistryTestProject,
  createTestProject,
} from './test-project.mjs';

const args = process.argv.slice(2);
const mode = args[0] || 'preview';
const options = {};

for (let i = 1; i < args.length; i += 2) {
  if (args[i].startsWith('--')) {
    options[args[i].slice(2)] = args[i + 1];
  }
}

console.log(`\n=== ReleaseKit Test Harness (CI Simulation) ===`);
console.log(`Mode: ${mode}`);
console.log(`Options:`, options);
console.log('');

let projectDir;
try {
  if (mode === 'release-multi' || mode === 'release-multi-npm-disabled') {
    const npmEnabled = mode !== 'release-multi-npm-disabled';
    const testProject = createMultiRegistryTestProject({ npmEnabled });
    projectDir = testProject.projectDir;

    console.log(`\n--- Running ${mode} mode (npm ${npmEnabled ? 'enabled' : 'disabled'}) ---`);

    const envVars = {
      INPUT_MODE: 'release',
      INPUT_PROJECT_DIR: testProject.projectDir,
      INPUT_CONFIG: 'releasekit.config.json',
      INPUT_SKIP_PUBLISH: 'true',
      INPUT_SKIP_GITHUB_RELEASE: 'true',
      INPUT_SKIP_VERIFICATION: 'true',
      INPUT_SKIP_GIT: 'true',
      INPUT_VERBOSE: 'true',
      INPUT_BUMP: 'patch',
    };

    const result = runActionLocal(envVars);

    console.log('\n--- Action Output ---');
    console.log('Exit code:', result.status);
    if (result.stdout) {
      console.log('\nSTDOUT:');
      console.log(result.stdout);
    }
    if (result.stderr) {
      console.log('\nSTDERR:');
      console.log(result.stderr);
    }

    if (result.status !== 0) {
      throw new Error(`${mode} failed with exit code ${result.status}`);
    }

    // The Cargo.toml write happens before the sync strategy's "nothing updated" early return, so a
    // manifest check alone can't catch an abandoned cargo-only update.
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (!npmEnabled && /No packages were updated/i.test(output)) {
      throw new Error(`${mode}: run reported "No packages were updated" — the cargo-only update was abandoned`);
    }

    console.log('\n--- Verifying Multi-Registry Version Bumps ---');
    const bumpedVersion = '1.0.1';
    const expectedPkgVersion = npmEnabled ? bumpedVersion : '1.0.0';
    for (const pkgSlug of testProject.packages) {
      const pkgDir = path.join(testProject.projectDir, 'packages', pkgSlug);

      const pkgJsonPath = path.join(pkgDir, 'package.json');
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
      if (pkgJson.version !== expectedPkgVersion) {
        throw new Error(
          `${pkgSlug} package.json: expected ${expectedPkgVersion} (npm ${npmEnabled ? 'enabled' : 'disabled'}), got ${pkgJson.version}`,
        );
      }

      const cargoTomlPath = path.join(pkgDir, 'Cargo.toml');
      const cargoContent = fs.readFileSync(cargoTomlPath, 'utf-8');
      const cargoVersionMatch = cargoContent.match(/^version = "([^"]+)"/m);
      const cargoVersion = cargoVersionMatch?.[1];
      if (cargoVersion !== bumpedVersion) {
        throw new Error(`${pkgSlug} Cargo.toml: expected ${bumpedVersion}, got ${cargoVersion}`);
      }

      console.log(`✓ ${pkgSlug}: package.json=${pkgJson.version}, Cargo.toml=${cargoVersion}`);
    }

    console.log(`\n✅ ${mode} completed successfully`);
  } else if (mode === 'backfill') {
    const testProject = createBackfillTestProject();
    projectDir = testProject.projectDir;

    const runBackfill = (inputs) => {
      const result = runActionLocal({
        INPUT_MODE: 'backfill',
        INPUT_PROJECT_DIR: projectDir,
        INPUT_CONFIG: 'releasekit.config.json',
        ...inputs,
      });
      console.log(`\n--- Ran: ${result.args.join(' ')} ---`);
      if (result.stdout) {
        console.log(result.stdout);
      }
      if (result.stderr) {
        console.log(result.stderr);
      }
      return result;
    };

    const notesDir = path.join(projectDir, 'release-notes');
    const heldResult = runBackfill({ INPUT_ALL: 'true', INPUT_APPLY: 'true', INPUT_DRY_RUN: 'True' });
    assert.equal(heldResult.status, 0, 'a dry-run backfill should succeed');
    assert(!heldResult.args.includes('--apply'), 'a dry run should drop --apply');
    assert(!fs.existsSync(notesDir), 'a dry run should write no release notes');
    console.log('✓ dry-run drops --apply');

    const applyResult = runBackfill({ INPUT_ALL: 'true', INPUT_APPLY: 'true', INPUT_DRY_RUN: 'false' });
    if (applyResult.status !== 0) {
      throw new Error(`backfill --all failed with exit code ${applyResult.status}`);
    }

    console.log('\n--- Verifying backfilled release-notes files ---');
    const today = new Date().toISOString().slice(0, 10);
    for (const exp of testProject.expected) {
      const filePath = path.join(notesDir, exp.file);
      assert(fs.existsSync(filePath), `expected file ${exp.file} to exist`);
      const body = fs.readFileSync(filePath, 'utf-8');
      assert(body.includes(exp.date), `${exp.file} should be dated ${exp.date}`);
      assert(!body.includes(today), `${exp.file} should not be stamped with today's date (${today})`);
      for (const s of exp.has) {
        assert(body.includes(s), `${exp.file} should mention "${s}"`);
      }
      for (const s of exp.hasNot) {
        assert(!body.includes(s), `${exp.file} should NOT mention "${s}" (scoping)`);
      }
      console.log(`✓ ${exp.file}: dated ${exp.date}, scoped correctly`);
    }

    const dryResult = runBackfill({
      INPUT_PACKAGE: '@test/alpha',
      INPUT_PATH: 'packages/alpha',
      INPUT_FROM: '1.1.0',
    });
    if (dryResult.status !== 0) {
      throw new Error(`backfill --package failed with exit code ${dryResult.status}`);
    }
    // Dry-run logs go to stderr.
    const dryOut = `${dryResult.stdout ?? ''}${dryResult.stderr ?? ''}`;
    assert(dryOut.includes('@test/alpha'), '--package run should name the package');
    assert(dryOut.includes('Would backfill 1 version(s)'), '--from 1.1.0 should leave exactly one version');
    assert(dryOut.includes('1.1.0'), 'the remaining version should be 1.1.0');
    assert(dryOut.includes('alpha two'), "preview should include this package's commit");
    assert(!dryOut.includes('beta two'), 'preview should be scoped to packages/alpha (no beta commits)');
    console.log('✓ --package @test/alpha --path packages/alpha --from 1.1.0: single package, scoped, version-bounded');

    console.log(`\n✅ backfill completed successfully`);
  } else {
    const testProject = createTestProject();
    projectDir = testProject.projectDir;

    console.log(`\n--- Running ${mode} mode with INPUT_* env vars ---`);

    const envVars = {
      INPUT_MODE: mode,
      INPUT_PROJECT_DIR: testProject.projectDir,
      INPUT_CONFIG: 'releasekit.config.json',
      INPUT_DRY_RUN: 'True',
      INPUT_SKIP_PUBLISH: 'true',
      INPUT_SKIP_GITHUB_RELEASE: 'true',
      INPUT_SKIP_VERIFICATION: 'true',
      INPUT_SKIP_GIT: 'true',
    };

    if (mode === 'release') {
      envVars.INPUT_VERBOSE = 'true';
      envVars.INPUT_JSON = 'true';
      if (options.bump) {
        envVars.INPUT_BUMP = options.bump;
      }
    }

    if (mode === 'preview') {
      envVars.INPUT_PREVIEW_DRY_RUN = 'True';
    }

    const parsed = parseInputs(envVars);
    console.log(`Parsed mode from INPUT_MODE: ${parsed.mode}`);

    if (parsed.mode !== mode) {
      throw new Error(`Expected mode "${mode}" but parsed as "${parsed.mode}"`);
    }
    console.log('✓ INPUT_MODE correctly parsed from env vars');

    assert.throws(
      () => parseInputs({ ...envVars, INPUT_MODE: 'standing-pr-publish' }),
      /dry-run is not supported/,
      'a mode without a dry run should reject one',
    );
    console.log('✓ dry-run rejected for a mode without one');

    const gitStatus = () => execFileSync('git', ['status', '--porcelain'], { cwd: projectDir, encoding: 'utf-8' });
    const statusBefore = gitStatus();
    const result = runActionLocal(envVars);

    console.log('\n--- Action Output ---');
    console.log('Exit code:', result.status);
    if (result.stdout) {
      console.log('\nSTDOUT:');
      console.log(result.stdout);
    }
    if (result.stderr) {
      console.log('\nSTDERR:');
      console.log(result.stderr);
    }

    if (result.status !== 0) {
      throw new Error(`${mode} failed with exit code ${result.status}`);
    }

    assert(result.args.includes('--dry-run'), `INPUT_DRY_RUN=${envVars.INPUT_DRY_RUN} should pass --dry-run`);
    assert.equal(gitStatus(), statusBefore, 'a dry run should change no files');
    console.log(`✓ INPUT_DRY_RUN=${envVars.INPUT_DRY_RUN} ran as a dry run`);

    if (mode === 'release') {
      console.log('\n--- Verifying Release ---');

      try {
        verifyVersionCommit(projectDir);
        console.log('✓ Version commit exists');
      } catch (_e) {
        console.warn('⚠ Version commit not found (expected for dry-run without --skip-git)');
      }

      const expectedTags = ['pkg-a@1.0.1', 'pkg-b@1.0.1', 'pkg-c@1.0.1'];
      try {
        verifyTags(projectDir, expectedTags);
        console.log('✓ Tags exist:', expectedTags.join(', '));
      } catch (_e) {
        console.warn('⚠ Tags not found (expected for dry-run without --skip-git)');
      }

      const remoteRefs = getRemoteRefs(testProject.remotePath);
      console.log('Remote refs (should be empty - no actual push):');
      console.log(`  Branches: ${remoteRefs.branches || '(none)'}`);
      console.log(`  Tags: ${remoteRefs.tags || '(none)'}`);
    }

    if (mode === 'preview') {
      console.log('\n--- Verifying Preview ---');
      if (result.stdout?.includes('releasekit-preview')) {
        console.log('✓ Preview markdown generated');
        console.log('\nPreview content (first 500 chars):');
        console.log(result.stdout.substring(0, 500));
      } else {
        console.warn('⚠ No preview markdown found in output');
      }

      if (result.stdout?.includes('No release label detected')) {
        console.log('✓ No release label detected message present');
      }
    }

    console.log(`\n✅ ${mode} completed successfully`);
  }
} finally {
  if (projectDir && options.cleanup !== 'false') {
    console.log(`\n--- Cleanup ---`);
    cleanupTestProject(projectDir);
  }
}
