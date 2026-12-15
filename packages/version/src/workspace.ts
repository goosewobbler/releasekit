import { loadConfig } from './config.js';
import { discoverWorkspace, type Workspace } from './core/workspace.js';

/**
 * Discovers the workspace (npm, cargo & pub) once, for the version step and for package listings. Its `releasable`
 * packages are every one that can release, whether or not it changed: standing-PR selection resolves
 * `version.primaryPackages` against them, since a non-bumping primary never appears in `VersionOutput.updates[]` yet
 * must still anchor its release unit.
 */
export function loadWorkspace(options: { cwd?: string; configPath?: string } = {}): Workspace {
  const config = loadConfig({ cwd: options.cwd, configPath: options.configPath });
  // The root the config was loaded from, not process.cwd(), so primaries match against the configured workspace.
  return discoverWorkspace(config, options.cwd);
}
