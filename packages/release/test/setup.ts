import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach } from 'vitest';

// A workflow's variables make commands act as in GitHub Actions, so a test that passes locally would fail in CI.
for (const key of Object.keys(process.env)) {
  if (/^(GITHUB_|ACTIONS_|RUNNER_)/.test(key) || key === 'GH_TOKEN') {
    delete process.env[key];
  }
}

// Commands chdir into --project-dir, often a temp folder the test then deletes. Going back to a temp folder, not the
// package, keeps a test that timed out but is still running from writing to the repo's own files.
const cwd = mkdtempSync(join(tmpdir(), 'rk-release-cwd-'));
process.chdir(cwd);
afterEach(() => process.chdir(cwd));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
