import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBackfillArgs, buildPreviewArgs, buildReleaseArgs, parseInputs } from '../run-action.mjs';

const ARG_BUILDERS = { release: buildReleaseArgs, preview: buildPreviewArgs, backfill: buildBackfillArgs };

export function runActionLocal(inputWithEnvVars, options = {}) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const actionDir = options.actionDir ?? path.resolve(scriptDir, '..', '..');
  const cliPath = path.join(actionDir, 'packages', 'release', 'dist', 'cli.js');

  if (!fs.existsSync(cliPath)) {
    throw new Error(`CLI not found at: ${cliPath}. Run "pnpm build" first.`);
  }

  const spawnEnv = {
    ...process.env,
    ...inputWithEnvVars,
  };

  const input = parseInputs(inputWithEnvVars);
  const mode = input.mode;
  const buildArgs = ARG_BUILDERS[mode];
  if (!buildArgs) {
    throw new Error(`The harness can't run mode "${mode}". Expected one of: ${Object.keys(ARG_BUILDERS).join(', ')}.`);
  }

  for (const k of Object.keys(spawnEnv).filter((k) => k.startsWith('INPUT_'))) {
    delete spawnEnv[k];
  }

  const args = buildArgs(input);

  const projectDir = input.projectDir || '.';
  let resolvedProjectDir;
  if (path.isAbsolute(projectDir)) {
    resolvedProjectDir = projectDir;
  } else if (projectDir === '.') {
    resolvedProjectDir = process.cwd();
  } else {
    resolvedProjectDir = path.resolve(process.cwd(), projectDir);
  }

  const userNodeModules = path.join(resolvedProjectDir, 'node_modules');
  const userPnpmStore = path.join(resolvedProjectDir, 'node_modules', '.pnpm');

  function collectNodePaths(baseDirs) {
    const paths = [];
    for (const base of baseDirs) {
      paths.push(base);
      try {
        if (base.includes('.pnpm')) {
          const entries = fs.readdirSync(base, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const pkgNodeModules = path.join(base, entry.name, 'node_modules');
              try {
                fs.accessSync(pkgNodeModules);
                paths.push(pkgNodeModules);
              } catch {}
            }
          }
        }
      } catch {}
    }
    return paths;
  }

  // Only the project's node_modules, mimicking CI where the action's node_modules aren't available.
  const nodePaths = collectNodePaths([userNodeModules, userPnpmStore])
    .filter((p) => {
      try {
        fs.accessSync(p);
        return true;
      } catch {
        return false;
      }
    })
    .join(':');

  const finalSpawnEnv = {
    ...spawnEnv,
    NODE_PATH: nodePaths,
    PNPM_HOME: process.env.PNPM_HOME,
  };

  const result = spawnSync('node', [cliPath, ...args], {
    encoding: 'utf-8',
    env: finalSpawnEnv,
    cwd: resolvedProjectDir,
  });

  return { mode, args, ...result };
}
