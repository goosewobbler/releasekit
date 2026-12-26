import { info } from '@releasekit/core';

export interface LabelConfig {
  graduate: string;
  graduatePackagePrefix: string;
  prerelease: string;
  skip: string;
  immediate: string;
  retry: string;
  previewNotes: string;
  major: string;
  minor: string;
  patch: string;
  withPrerequisites: string;
}

export const DEFAULT_LABELS: LabelConfig = {
  graduate: 'release:graduate',
  graduatePackagePrefix: 'graduate:',
  prerelease: 'channel:prerelease',
  skip: 'release:skip',
  immediate: 'release:immediate',
  retry: 'release:retry',
  previewNotes: 'release:preview-notes',
  major: 'bump:major',
  minor: 'bump:minor',
  patch: 'bump:patch',
  withPrerequisites: 'release:with-prerequisites',
};

/** Falls back on an empty prefix too, which would otherwise match every label. */
function graduatePrefix(labels: Partial<LabelConfig> | undefined): string {
  return labels?.graduatePackagePrefix || DEFAULT_LABELS.graduatePackagePrefix;
}

export function graduatePackageLabel(packageName: string, labels?: Partial<LabelConfig>): string {
  return `${graduatePrefix(labels)}${packageName}`;
}

/** Case-insensitive, like GitHub's label uniqueness. The bare prefix doesn't match. */
export function isGraduatePackageLabel(label: string, labels?: Partial<LabelConfig>): boolean {
  const prefix = graduatePrefix(labels);
  return label.length > prefix.length && label.toLowerCase().startsWith(prefix.toLowerCase());
}

export function graduatedPackageFromLabel(label: string, labels?: Partial<LabelConfig>): string | undefined {
  return isGraduatePackageLabel(label, labels) ? label.slice(graduatePrefix(labels).length) : undefined;
}

export function resolveScopeFlag(scope: string, scopeLabels: Record<string, string> | undefined): string {
  if (!scopeLabels || Object.keys(scopeLabels).length === 0) {
    throw new Error(`--scope "${scope}" provided but ci.scopeLabels is not configured`);
  }
  const target = resolveScopeToTarget(scope, scopeLabels);
  info(`Scope "${scope}" resolved to target: ${target}`);
  return target;
}

export function resolveScopeToTarget(scopeName: string, scopeLabels: Record<string, string>): string {
  const prefixed = `scope:${scopeName}`;
  if (scopeLabels[prefixed]) {
    return scopeLabels[prefixed];
  }
  if (scopeLabels[scopeName]) {
    return scopeLabels[scopeName];
  }
  const available = Object.keys(scopeLabels).join(', ');
  throw new Error(`Scope "${scopeName}" not found in ci.scopeLabels. Available: ${available}`);
}
