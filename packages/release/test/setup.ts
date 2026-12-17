import { afterEach } from 'vitest';

// A workflow's variables make commands act as in GitHub Actions, so a test that passes locally would fail in CI.
for (const key of Object.keys(process.env)) {
  if (/^(GITHUB_|ACTIONS_|RUNNER_)/.test(key) || key === 'GH_TOKEN') {
    delete process.env[key];
  }
}

// Commands chdir into --project-dir, often a temp folder the test then deletes.
const cwd = process.cwd();
afterEach(() => process.chdir(cwd));
