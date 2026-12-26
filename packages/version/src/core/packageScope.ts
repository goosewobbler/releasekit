import path from 'node:path';
import {
  shouldMatchPackageTargets,
  unscopedPackageName,
  type VersionChangelogEntry,
  type VersionOutput,
} from '@releasekit/core';
import type { Config } from '../types.js';
import { log } from '../utils/logging.js';
import { resolveGroups } from './groupResolution.js';
import type { Workspace } from './workspace.js';

/**
 * The package a commit-scope token names: the one `version.commitScopes` gives, else the package it's listed under when
 * the token is one of its names, else the only package with that name, unscoped name or directory name, in that order.
 */
export function scopeTokenResolver(
  packages: Workspace['discovered'],
  config: Pick<Config, 'commitScopes'>,
): (token: string, listedUnder: string) => string | undefined {
  const namings: Array<(pkg: Workspace['discovered'][number]) => string> = [
    (pkg) => pkg.packageJson.name,
    (pkg) => unscopedPackageName(pkg.packageJson.name),
    (pkg) => path.basename(pkg.dir),
  ];
  const configured = new Map<string, string>();
  for (const [token, name] of Object.entries(config.commitScopes ?? {})) {
    if (packages.some((p) => p.packageJson.name === name)) {
      configured.set(token, name);
    } else {
      log(`version.commitScopes.${token} names '${name}', which is not a package in this workspace`, 'warning');
    }
  }
  return (token, listedUnder) => {
    const matches = namings.map((nameOf) => packages.filter((p) => nameOf(p) === token).map((p) => p.packageJson.name));
    if (configured.has(token) || matches.flat().includes(listedUnder)) {
      return configured.get(token) ?? listedUnder;
    }
    const best = matches.find((names) => names.length > 0);
    return best?.length === 1 ? best[0] : undefined;
  };
}

export type EntryLabeller = (packageName: string, entry: VersionChangelogEntry) => VersionChangelogEntry;

/** Sets `packageScope` on an entry whose scope repeats the heading it's listed under. */
export function createEntryLabeller(workspace: Pick<Workspace, 'discovered'>, config: Config): EntryLabeller {
  const resolve = scopeTokenResolver(workspace.discovered, config);
  const groups = resolveGroups(config, workspace.discovered);
  const isPrimary = (name: string) => shouldMatchPackageTargets(name, config.primaryPackages ?? []);

  return (packageName, entry) => {
    if (!entry.scope) {
      return entry;
    }
    const group = groups.groupOf(packageName);
    const mates = group && !group.implicit ? group.members.map((p) => p.packageJson.name) : [];
    // For a primary's group-mate, the group's other names say nothing either.
    const isMember = !isPrimary(packageName) && mates.some(isPrimary);
    const tokens = entry.scope
      .split(',')
      .map((token) => ({ token: token.trim(), name: resolve(token.trim(), packageName) }));
    const repeats = (name: string) => (isMember ? mates.includes(name) : name === packageName);
    if (!tokens.some(({ name }) => name !== undefined && repeats(name))) {
      return entry;
    }
    // Left alone, another primary's name would read as if a member's change were only for that one.
    const kept = tokens.filter(({ name }) => name === undefined || !(repeats(name) || (isMember && isPrimary(name))));
    return { ...entry, packageScope: kept.map(({ token }) => token).join(',') };
  };
}

export function labelChangelogEntries(output: VersionOutput, label: EntryLabeller): void {
  for (const changelog of output.changelogs) {
    changelog.entries = changelog.entries.map((entry) => label(changelog.packageName, entry));
  }
}
