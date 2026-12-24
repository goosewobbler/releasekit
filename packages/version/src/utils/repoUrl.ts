import fs from 'node:fs';
import * as path from 'node:path';
import { parseCargoToml, parsePubspec } from '@releasekit/config';
import { findCargoWorkspaceRoot } from '@releasekit/core';

/** Undefined for anything without a host, such as a local path or npm's `owner/repo` shorthand. */
export function toWebUrl(url: string): string | undefined {
  const [, scpHost, scpPath] = url.match(/^(?:[^@/:]+@)?([^/:]+):(?!\/\/)\/?(.+)$/) ?? [];
  const isScp = scpHost?.includes('.');
  try {
    const parsed = new URL(isScp ? `ssh://${scpHost}/${scpPath}` : url.replace(/^git\+/, ''));
    if (!parsed.hostname || parsed.protocol === 'file:') {
      return undefined;
    }
    const isWeb = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    const origin = isWeb ? `${parsed.protocol}//${parsed.host}` : `https://${parsed.hostname}`;
    // Manifests in a monorepo often link the package's own directory.
    const repoPath = parsed.pathname.replace(/^(\/[^/]+\/[^/]+.*?)(?:\/-)?\/tree\/.*$/, '$1');
    return `${origin}${repoPath.replace(/\/$/, '').replace(/\.git$/, '')}`;
  } catch {
    return undefined;
  }
}

const HOSTS_WITH_COMPARE_LINKS = ['github.com', 'gitlab.com', 'bitbucket.org'];

/** Limited to known hosts, since a remote's host may be an SSH alias or serve its web pages elsewhere. */
export function remoteRepoUrl(remote: string): string | undefined {
  const url = toWebUrl(remote);
  return url && HOSTS_WITH_COMPARE_LINKS.includes(new URL(url).hostname) ? url : undefined;
}

function packageJsonRepository(dir: string): unknown {
  const { repository } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return typeof repository === 'string' ? repository : repository?.url;
}

function cargoRepository(dir: string): unknown {
  const repository = parseCargoToml(path.join(dir, 'Cargo.toml')).package?.repository;
  if ((repository as { workspace?: unknown } | undefined)?.workspace !== true) {
    return repository;
  }
  const root = parseCargoToml(path.join(findCargoWorkspaceRoot(dir), 'Cargo.toml'));
  return (root.workspace?.package as { repository?: unknown } | undefined)?.repository;
}

function pubspecRepository(dir: string): unknown {
  return parsePubspec(path.join(dir, 'pubspec.yaml')).repository;
}

/** From the first of the package's manifests that names a repository. */
export function readRepoUrl(pkgDir: string): string | undefined {
  for (const read of [packageJsonRepository, cargoRepository, pubspecRepository]) {
    try {
      const repository = read(pkgDir);
      const url = typeof repository === 'string' ? toWebUrl(repository) : undefined;
      if (url) {
        return url;
      }
    } catch {
      // A missing or malformed manifest names no repository.
    }
  }
  return undefined;
}
