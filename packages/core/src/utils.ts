export function sanitizePackageName(name: string): string {
  return name.startsWith('@') ? name.slice(1).replace(/\//g, '-') : name;
}

export function unscopedPackageName(name: string): string {
  return name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
}

export function startsWithPackageName(tag: string, packageName: string): boolean {
  return [packageName, sanitizePackageName(packageName), unscopedPackageName(packageName)].some(
    (name) => tag.startsWith(name) && /^[^a-z0-9]/i.test(tag.slice(name.length)),
  );
}

export function matchesPackageName(name: string, packageName: string): boolean {
  return name === packageName || name === sanitizePackageName(packageName);
}

/**
 * Whether a package gets a GitHub release of its own. `githubRelease` is the `publish.githubRelease` config, or
 * `undefined` when no GitHub releases are created.
 */
export function hasOwnGitHubRelease(
  githubRelease: { perPackage: boolean; skipPackages: readonly string[] } | undefined,
  packageName: string,
): boolean {
  return (
    githubRelease?.perPackage === true &&
    !githubRelease.skipPackages.some((name) => matchesPackageName(name, packageName))
  );
}

/**
 * `execFile` spawns with no shell, but a leading-`-` positional is still argument injection into git/gh. Tag, ref
 * and package names never legitimately start with `-`.
 */
export function assertNotOption(value: string, kind: string): void {
  if (value.startsWith('-')) {
    throw new Error(`Refusing to run: ${kind} '${value}' looks like an option (starts with '-')`);
  }
}
