import { sanitizePackageName, unscopedPackageName } from '@releasekit/core';
import { log } from './logging.js';

export function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PACKAGE_NAME_VARIABLES = [
  { variable: 'packageName', value: sanitizePackageName },
  { variable: 'fullPackageName', value: (name: string) => name },
  { variable: 'unscopedPackageName', value: unscopedPackageName },
] as const;

function hasPackageNameVariable(template: string): boolean {
  return PACKAGE_NAME_VARIABLES.some(({ variable }) => template.includes(`\${${variable}}`));
}

export function substitutePackageName(template: string, packageName: string | null | undefined): string {
  return PACKAGE_NAME_VARIABLES.reduce(
    (out, { variable, value }) => out.replaceAll(`\${${variable}}`, () => (packageName ? value(packageName) : '')),
    template,
  );
}

export function resolveTagTemplate(tagTemplate: string | undefined, packageSpecificTags: boolean | undefined): string {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: template-placeholder syntax
  return tagTemplate ?? (packageSpecificTags ? '${packageName}@${prefix}${version}' : '${prefix}${version}');
}

export function formatVersionPrefix(prefix: string): string {
  return prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
}

export function formatTag(
  version: string,
  prefix: string,
  packageName?: string | null,
  template?: string,
  packageSpecificTags?: boolean,
): string {
  if (template && hasPackageNameVariable(template) && !packageName) {
    log(
      `Warning: Your tagTemplate contains a package-name variable but no package name is available.\n` +
        `This will result in an empty package name in the tag (e.g., "@v1.0.0" instead of "my-package@v1.0.0").\n\n` +
        `To fix this:\n` +
        `• If using sync mode: Set "packageSpecificTags": true in your config to enable package names in tags\n` +
        `• If you want global tags: Remove the package-name variable from your tagTemplate (e.g., use "\${prefix}\${version}")\n` +
        `• If versioning packages on their own (async mode): Ensure your package.json has a valid "name" field`,
      'warning',
    );
  }

  if (template) {
    return substitutePackageName(
      template.replace(/\$\{version\}/g, version).replace(/\$\{prefix\}/g, prefix),
      packageName,
    );
  }

  if (packageSpecificTags && packageName) {
    return `${sanitizePackageName(packageName)}@${prefix}${version}`;
  }

  return `${prefix}${version}`;
}

export function buildTagStripPatternFromTemplate(template: string, packageName: string, prefix: string): string {
  if (!template) {
    return '';
  }
  /* biome-ignore lint/suspicious/noTemplateCurlyInString: searching for literal template placeholder */
  const prefixPart = template.split('${version}')[0] ?? '';
  return escapeRegExp(substitutePackageName(prefixPart.replace(/\$\{prefix\}/g, prefix), packageName));
}

/** The text before `${version}` in a sync or single release's tags. */
export function globalTagPrefix(tagTemplate: string | undefined, versionPrefix = ''): string {
  return deriveBaselineTagPrefix(resolveTagTemplate(tagTemplate, false), formatVersionPrefix(versionPrefix)) ?? '';
}

/** Narrows `getLatestTag` to a template's tag family, and recognises baseline tags when stripping them for display. */
export function deriveBaselineTagPrefix(
  template: string | undefined,
  formattedPrefix: string,
  packageName?: string,
): string | undefined {
  if (!template) {
    return undefined;
  }
  return substitutePackageName(
    (template.split('${' + 'version}')[0] ?? '').replace(/\$\{prefix\}/g, formattedPrefix),
    packageName,
  );
}
