import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RELEASEKIT = fileURLToPath(new URL('../../packages/release/dist/dispatcher.js', import.meta.url));

/** Writes the version record from the repo's release tags with `releasekit init` and commits it, as an adopter does. */
export function adoptReleases(repo: string, tagTemplate: string): void {
  execFileSync(process.execPath, [RELEASEKIT, 'init', '--tag-template', tagTemplate], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', 'releasekit.versions.json'], { cwd: repo });
  execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'chore: adopt the version record'],
    { cwd: repo },
  );
}
