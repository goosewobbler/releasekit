import { loadConfig } from './config.js';
import { discoverWorkspace, type Workspace } from './core/workspace.js';

/** Loads the config and discovers the npm, cargo & pub packages of the project it describes. */
export function loadWorkspace(options: { cwd?: string; configPath?: string } = {}): Workspace {
  const config = loadConfig({ cwd: options.cwd, configPath: options.configPath });
  return discoverWorkspace(config, options.cwd);
}
