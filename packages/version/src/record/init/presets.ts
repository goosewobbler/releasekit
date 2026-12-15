import fs from 'node:fs';
import path from 'node:path';
import type { Package } from '@manypkg/get-packages';
import { sanitizePackageName } from '@releasekit/core';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import type { Config } from '../../types.js';
import { formatVersionPrefix, resolveTagTemplate } from '../../utils/formatting.js';
import { versionRecordKey } from '../versionRecord.js';

export const TOOLS = ['changesets', 'lerna', 'release-it', 'semantic-release', 'release-please', 'releasekit'] as const;
export type Tool = (typeof TOOLS)[number];

/** A package's tags, each `${version}` in one of its templates, else why the tool never tagged it. */
export type PackageTags = { templates: string[] } | { reason: string };

export interface TagShape {
  /** The tool, or the template, the shape came from. */
  label: string;
  tags(pkg: Package): PackageTags;
  /** False where the tool's config couldn't be read, so its default is used only if the repo's tags match it. */
  confirmed: boolean;
}

interface ShapeContext {
  root: string;
  config: Config;
}

const VERSION = `\${version}`;

function unscoped(name: string): string {
  return name.replace(/^@[^/]+\//, '');
}

/** `tagTemplate`'s syntax, with the package-name variables `tagTemplate` takes. */
export function templateShape(label: string, template: string, versionPrefix: string): TagShape {
  if (!template.includes(VERSION)) {
    throw new Error(`The tag template "${template}" has no \${version}.`);
  }
  const unknown = template.match(/\$\{(?!(?:version|prefix|packageName|fullPackageName|unscopedPackageName)\})[^}]*\}/);
  if (unknown) {
    throw new Error(
      `The tag template "${template}" uses ${unknown[0]}, which init can't fill in. Pass --tag-template.`,
    );
  }
  return {
    label,
    confirmed: true,
    tags: (pkg) => {
      const name = pkg.packageJson.name;
      return {
        templates: [
          template
            .replace(/\$\{prefix\}/g, versionPrefix)
            .replace(/\$\{packageName\}/g, sanitizePackageName(name))
            .replace(/\$\{fullPackageName\}/g, name)
            .replace(/\$\{unscopedPackageName\}/g, unscoped(name)),
        ],
      };
    },
  };
}

function fixedShape(label: string, templates: string[], confirmed = true): TagShape {
  return { label, confirmed, tags: () => ({ templates }) };
}

/** A config file's contents, `undefined` for one that can't be read without running it or doesn't parse. */
function readConfigFile(file: string): Record<string, unknown> | undefined {
  const text = fs.readFileSync(file, 'utf-8');
  const ext = path.extname(file);
  try {
    if (ext === '.toml') {
      return parseToml(text);
    }
    if (ext === '.yaml' || ext === '.yml' || ext === '') {
      return parseYaml(text) ?? {};
    }
    if (ext === '.json' || ext === '.jsonc' || ext === '.json5') {
      const errors: ParseError[] = [];
      const parsed = parseJsonc(text, errors, { allowTrailingComma: true });
      return errors.length === 0 ? parsed : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** The first of `names` in `root`, else `package.json`'s `key`, as a found config whose contents may be unreadable. */
function findConfig(
  root: string,
  names: string[],
  packageJsonKey: string,
): { config: Record<string, unknown> | undefined } | undefined {
  for (const name of names) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) {
      return { config: readConfigFile(file) };
    }
  }
  const packageJson = readJson(path.join(root, 'package.json'));
  if (packageJson && packageJsonKey in packageJson) {
    return { config: asRecord(packageJson[packageJsonKey]) };
  }
  return undefined;
}

function isMonorepo(root: string): boolean {
  return (
    fs.existsSync(path.join(root, 'pnpm-workspace.yaml')) ||
    'workspaces' in (readJson(path.join(root, 'package.json')) ?? {})
  );
}

const CHANGESETS_CONFIG = path.join('.changeset', 'config.json');

function changesets(root: string): TagShape {
  const shape = isMonorepo(root)
    ? templateShape('changesets', `\${fullPackageName}@\${version}`, '')
    : fixedShape('changesets', [`v\${version}`]);
  if (asRecord(readJson(path.join(root, CHANGESETS_CONFIG))?.privatePackages).tag === true) {
    return shape;
  }
  return {
    ...shape,
    tags: (pkg) => (pkg.packageJson.private ? { reason: "changesets doesn't tag private packages" } : shape.tags(pkg)),
  };
}

function lerna(root: string): TagShape {
  const read = readJson(path.join(root, 'lerna.json'));
  const config = read ?? {};
  const options = { ...config, ...asRecord(asRecord(config.command).version) };
  if (config.version === 'independent') {
    const separator = stringOr(options.tagVersionSeparator, '@');
    return templateShape('lerna', `\${fullPackageName}${separator}\${version}`, '');
  }
  return fixedShape('lerna', [`${stringOr(options.tagVersionPrefix, 'v')}\${version}`], read !== undefined);
}

const RELEASE_IT_FILES = ['json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'js', 'ts', 'mjs', 'cjs'].map(
  (ext) => `.release-it.${ext}`,
);

function releaseIt(root: string): TagShape {
  const found = findConfig(root, RELEASE_IT_FILES, 'release-it');
  const tagName = asRecord(found?.config?.git).tagName;
  if (typeof tagName === 'string') {
    const template = tagName.replace(/\$\{(?:npm\.)?name\}/g, `\${fullPackageName}`);
    return templateShape('release-it', template, '');
  }
  // Without tagName, release-it follows the latest tag's shape.
  return fixedShape('release-it', [`v\${version}`, VERSION], found?.config !== undefined);
}

const SEMANTIC_RELEASE_FILES = [
  '.releaserc',
  ...['json', 'yaml', 'yml', 'js', 'ts', 'mjs', 'cjs'].map((ext) => `.releaserc.${ext}`),
  ...['js', 'ts', 'mjs', 'cjs'].map((ext) => `release.config.${ext}`),
  ...['', '.json', '.yaml', '.yml', '.js', '.ts', '.mjs', '.cjs'].map((ext) => `.config/releaserc${ext}`),
];

function semanticRelease(root: string): TagShape {
  const found = findConfig(root, SEMANTIC_RELEASE_FILES, 'release');
  const tagFormat = found?.config?.tagFormat;
  if (typeof tagFormat === 'string') {
    return templateShape('semantic-release', tagFormat, '');
  }
  return fixedShape('semantic-release', [`v\${version}`], found?.config !== undefined);
}

const RELEASE_PLEASE_CONFIG = 'release-please-config.json';

function releasePlease(root: string): TagShape {
  const file = path.join(root, RELEASE_PLEASE_CONFIG);
  if (!fs.existsSync(file)) {
    // The CLI's --release-type runs without a config file.
    return fixedShape('release-please', [`v\${version}`]);
  }
  const read = readJson(file);
  const config = read ?? {};
  const packages = asRecord(config.packages);
  return {
    label: 'release-please',
    confirmed: read !== undefined,
    tags: (pkg) => {
      const key = versionRecordKey(root, pkg.dir);
      if (!(key in packages)) {
        return { reason: `${RELEASE_PLEASE_CONFIG} has no entry for ${key}` };
      }
      const options = { ...config, ...asRecord(packages[key]) };
      const v = options['include-v-in-tag'] === false ? '' : 'v';
      if (options['include-component-in-tag'] === false) {
        return { templates: [`${v}\${version}`] };
      }
      const component = stringOr(options.component, unscoped(stringOr(options['package-name'], pkg.packageJson.name)));
      return { templates: [`${component}${stringOr(options['tag-separator'], '-')}${v}\${version}`] };
    },
  };
}

function releasekit({ config }: ShapeContext): TagShape {
  return templateShape(
    'releasekit',
    resolveTagTemplate(config.tagTemplate, config.packageSpecificTags),
    formatVersionPrefix(config.versionPrefix),
  );
}

/** The shape `--from` names, from the tool's config if there is one, else the tool's default. */
export function toolShape(tool: Tool, context: ShapeContext): TagShape {
  return tool === 'releasekit' ? releasekit(context) : TOOL_SHAPES[tool](context.root);
}

const TOOL_SHAPES: Record<Exclude<Tool, 'releasekit'>, (root: string) => TagShape> = {
  changesets,
  lerna,
  'release-it': releaseIt,
  'semantic-release': semanticRelease,
  'release-please': releasePlease,
};

const HAS_CONFIG: Record<Exclude<Tool, 'releasekit'>, (root: string) => boolean> = {
  changesets: (root) => fs.existsSync(path.join(root, CHANGESETS_CONFIG)),
  lerna: (root) => fs.existsSync(path.join(root, 'lerna.json')),
  'release-it': (root) => findConfig(root, RELEASE_IT_FILES, 'release-it') !== undefined,
  'semantic-release': (root) => findConfig(root, SEMANTIC_RELEASE_FILES, 'release') !== undefined,
  'release-please': (root) => fs.existsSync(path.join(root, RELEASE_PLEASE_CONFIG)),
};

/**
 * The shapes of the tools whose configs the repo has, and the first error from a config whose tags init can't read.
 * ReleaseKit's own counts only where the repo had a config.
 */
export function detectShapes(
  context: ShapeContext,
  hasReleaseKitConfig: boolean,
): { shapes: TagShape[]; unusable?: Error } {
  const tools = (Object.keys(HAS_CONFIG) as Array<keyof typeof HAS_CONFIG>).filter((tool) =>
    HAS_CONFIG[tool](context.root),
  );
  const builders = tools.map((tool) => () => TOOL_SHAPES[tool](context.root));
  if (hasReleaseKitConfig) {
    builders.push(() => ({ ...releasekit(context), confirmed: false }));
  }
  const shapes: TagShape[] = [];
  let unusable: Error | undefined;
  for (const build of builders) {
    try {
      shapes.push(build());
    } catch (error) {
      unusable ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  return { shapes, unusable };
}

/** Each tool's default shape, for a repo with no tool config to read. */
export function searchShapes(): TagShape[] {
  return [
    `\${fullPackageName}@\${version}`,
    `\${unscopedPackageName}-v\${version}`,
    `\${packageName}@v\${version}`,
    `v\${version}`,
    VERSION,
  ].map((template) => templateShape(template, template, ''));
}
