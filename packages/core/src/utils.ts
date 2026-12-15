export function sanitizePackageName(name: string): string {
  return name.startsWith('@') ? name.slice(1).replace(/\//g, '-') : name;
}

export function unscopedPackageName(name: string): string {
  return name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
}

export function matchesPackageName(name: string, packageName: string): boolean {
  return name === packageName || name === sanitizePackageName(packageName);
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
