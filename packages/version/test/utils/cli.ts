import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { unwrapEnvelope, type VersionOutput } from '@releasekit/core';

export function executeCliCommand(command: string, cwd: string, dryRun = true) {
  const cliPath = join(process.cwd(), 'dist/cli.js');
  const args = command.split(' ');
  if (dryRun) {
    args.push('--dry-run');
  }
  return spawnSync('node', [cliPath, ...args], { cwd, encoding: 'utf-8' });
}

/** Read a `--json` run's stdout the way `notes` and `publish` do: unwrapped to its `VersionOutput`. */
export function readVersionOutput(stdout: string): VersionOutput {
  return unwrapEnvelope(JSON.parse(stdout)) as VersionOutput;
}

/** Runs `--json` and reads its output. A failed run throws with the CLI's stderr. */
export function runVersionJson(cwd: string, args = '', dryRun = true): VersionOutput {
  const result = executeCliCommand(args ? `--json ${args}` : '--json', cwd, dryRun);
  if (result.status !== 0) {
    const cause = result.error?.message ?? (result.signal ? `killed by ${result.signal}` : `exit ${result.status}`);
    throw new Error(`version failed (${cause}):\n${result.stderr}`);
  }
  return readVersionOutput(result.stdout);
}

/** Runs the version engine with run options the CLI doesn't take, the way release's preview passes `baseRef`. */
export function runVersionEngine(cwd: string, runOptions: Record<string, unknown>): VersionOutput {
  const script = `
    import { VersionEngine, enableJsonOutput, getJsonData, loadConfig } from ${JSON.stringify(join(process.cwd(), 'dist/index.js'))};
    enableJsonOutput(true);
    const engine = new VersionEngine(loadConfig(), { dryRun: true, ...${JSON.stringify(runOptions)} });
    await engine.run(await engine.getWorkspacePackages());
    process.stdout.write(JSON.stringify(getJsonData()));
  `;
  const result = spawnSync('node', ['--input-type=module', '-e', script], { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`version engine failed:\n${result.stderr}`);
  }
  return JSON.parse(result.stdout) as VersionOutput;
}
