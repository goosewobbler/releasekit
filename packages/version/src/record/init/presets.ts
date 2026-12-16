import type { Package } from '@manypkg/get-packages';
import { sanitizePackageName } from '@releasekit/core';

export interface TagShape {
  /** The template the shape came from. */
  label: string;
  /** The package's tags, with `${version}` in place of the version. */
  template(pkg: Package): string;
  /**
   * Every package reads the same tags, so a package a release didn't bump keeps an older tag's version, as in lerna's
   * fixed mode.
   */
  shared: boolean;
}

const VERSION = `\${version}`;

function unscoped(name: string): string {
  return name.replace(/^@[^/]+\//, '');
}

/** `tagTemplate`'s syntax, with the package-name variables `tagTemplate` takes. */
export function templateShape(template: string, versionPrefix: string): TagShape {
  if (!template.includes(VERSION)) {
    throw new Error(`The tag template "${template}" has no \${version}.`);
  }
  const unknown = template.match(/\$\{(?!(?:version|prefix|packageName|fullPackageName|unscopedPackageName)\})[^}]*\}/);
  if (unknown) {
    throw new Error(`The tag template "${template}" uses ${unknown[0]}, which init can't fill in.`);
  }
  return {
    label: template,
    shared: !/\$\{(?:packageName|fullPackageName|unscopedPackageName)\}/.test(template),
    template: (pkg) => {
      const name = pkg.packageJson.name;
      return template
        .replace(/\$\{prefix\}/g, versionPrefix)
        .replace(/\$\{packageName\}/g, sanitizePackageName(name))
        .replace(/\$\{fullPackageName\}/g, name)
        .replace(/\$\{unscopedPackageName\}/g, unscoped(name));
    },
  };
}

/** The default tag shapes of changesets, lerna, release-it, semantic-release, release-please and ReleaseKit. */
export function searchShapes(): TagShape[] {
  return [
    `\${fullPackageName}@\${version}`,
    `\${fullPackageName}@v\${version}`,
    `\${unscopedPackageName}-v\${version}`,
    `\${packageName}@v\${version}`,
    `v\${version}`,
    VERSION,
  ].map((template) => templateShape(template, ''));
}
