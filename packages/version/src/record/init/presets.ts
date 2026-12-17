import type { Package } from '@manypkg/get-packages';
import { sanitizePackageName } from '@releasekit/core';

export interface TagShape {
  label: string;
  /** The template with `${prefix}` filled in. */
  pattern: string;
  /** The package's tag, with `${version}` in place of the version. */
  template(pkg: Package): string;
  /** Every package reads the same tags. */
  shared: boolean;
}

const VERSION = `\${version}`;

function unscoped(name: string): string {
  return name.replace(/^@[^/]+\//, '');
}

/** A shape in `tagTemplate`'s syntax. */
export function templateShape(template: string, versionPrefix: string): TagShape {
  if (!template.includes(VERSION)) {
    throw new Error(`The tag template "${template}" has no \${version}.`);
  }
  const unknown = template.match(/\$\{(?!(?:version|prefix|packageName|fullPackageName|unscopedPackageName)\})[^}]*\}/);
  if (unknown) {
    throw new Error(`The tag template "${template}" uses ${unknown[0]}, which init can't fill in.`);
  }
  const pattern = template.replace(/\$\{prefix\}/g, versionPrefix);
  return {
    label: template,
    pattern,
    shared: !/\$\{(?:packageName|fullPackageName|unscopedPackageName)\}/.test(template),
    template: (pkg) => {
      const name = pkg.packageJson.name;
      return pattern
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
    `\${unscopedPackageName}-v\${version}`,
    `\${packageName}@v\${version}`,
    `v\${version}`,
    VERSION,
  ].map((template) => templateShape(template, ''));
}
