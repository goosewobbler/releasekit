import { createGitCli } from '@releasekit/git';

// actions/setup-node before v7 exports this when given a registry-url and no NODE_AUTH_TOKEN.
const SETUP_NODE_PLACEHOLDER_TOKEN = 'XXXXX-XXXXX-XXXXX-XXXXX';

export function detectNpmAuth(): 'oidc' | 'token' | null {
  if (process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    return 'oidc';
  }
  const nodeAuthToken = process.env.NODE_AUTH_TOKEN;
  if (process.env.NPM_TOKEN || (nodeAuthToken && nodeAuthToken !== SETUP_NODE_PLACEHOLDER_TOKEN)) {
    return 'token';
  }
  return null;
}

export function hasCargoAuth(): boolean {
  return !!process.env.CARGO_REGISTRY_TOKEN;
}

/** Without PUB_TOKEN, OIDC automated publishing is assumed. */
export function hasPubTokenAuth(): boolean {
  return !!process.env.PUB_TOKEN;
}

export async function detectGitPushMethod(remote: string, cwd: string): Promise<'ssh' | 'https'> {
  const url = (await createGitCli().remoteUrl(remote, cwd)) ?? '';

  if (url.startsWith('git@') || url.startsWith('ssh://')) {
    return 'ssh';
  }
  return 'https';
}
