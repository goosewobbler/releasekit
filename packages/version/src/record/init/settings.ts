import { containsVersion } from '@releasekit/core';
import type { Config } from '../../types.js';
import { formatVersionPrefix } from '../../utils/formatting.js';
import type { TagShape } from './presets.js';

export interface InitSetting {
  key: 'versionPrefix' | 'tagTemplate' | 'packageSpecificTags' | 'sync' | 'includePrivate' | 'skip';
  value: string | boolean | string[];
  /** What in the repo shows it, such as "tags such as @scope/a@1.2.0". */
  evidence: string;
}

export interface InitDifference extends InitSetting {
  /** For tagTemplate, the shape of the config's tags. */
  configured: InitSetting['value'];
}

export interface InitSettings {
  /** The settings a new config needs, where they differ from ReleaseKit's defaults. */
  settings: InitSetting[];
  /** Where the loaded config differs from what the repo shows. */
  differences: InitDifference[];
  /** A per-package shape's packages all have one version, which `sync` keeps them on. */
  lockstep: boolean;
  /** Why ReleaseKit's tags start a new series, where they do. */
  newSeries?: string;
}

export interface Evidence {
  shape: TagShape | undefined;
  /** Some of the tags in `shape`. */
  tags: string[];
  /** The versions of the packages ReleaseKit versions: the record's, or the manifest's where it has no entry. */
  versions: Array<{ name: string; version: string }>;
  /** Some of the private packages' tags in a per-package `shape`. */
  privateTags: string[];
  /** The private packages with no tags in that shape. */
  untaggedPrivate: string[];
  /** Why no shape was chosen, where the tags have more than one. */
  conflict?: string;
}

const VERSION = `\${version}`;

/** The settings that give ReleaseKit's tags this shape, `undefined` where none can. */
function tagSettings(pattern: string): Pick<InitSetting, 'key' | 'value'>[] | undefined {
  if (!pattern.endsWith(VERSION) || containsVersion(pattern.split(VERSION)[0])) {
    return undefined;
  }
  if (pattern === `v${VERSION}`) {
    return [];
  }
  if (pattern === VERSION) {
    return [{ key: 'versionPrefix', value: '' }];
  }
  if (pattern === `\${packageName}@v${VERSION}`) {
    return [{ key: 'packageSpecificTags', value: true }];
  }
  if (/\$\{(?:packageName|fullPackageName|unscopedPackageName)\}/.test(pattern)) {
    return [
      { key: 'tagTemplate', value: pattern },
      { key: 'packageSpecificTags', value: true },
    ];
  }
  return [{ key: 'tagTemplate', value: pattern }];
}

/** The settings that continue the repo's releases, from its tag shape and the record. */
export function adoptSettings(
  { shape, tags, versions, privateTags, untaggedPrivate, conflict }: Evidence,
  config: Config,
): InitSettings {
  const result: InitSettings = { settings: [], differences: [], lockstep: false };
  if (!shape) {
    result.newSeries = conflict ?? 'the repo has no release tags in a shape init knows';
    return result;
  }
  const add = (setting: InitSetting, configured: InitSetting['value']) => {
    result.settings.push(setting);
    if (configured !== setting.value) {
      result.differences.push({ ...setting, configured });
    }
  };
  const tagged = tagSettings(shape.pattern);
  if (tagged) {
    const fromTags = tags.length > 0 ? `tags such as ${tags.join(', ')}` : '--tag-template';
    result.settings.push(...tagged.map((setting) => ({ ...setting, evidence: fromTags })));

    const perPackage = !shape.shared;
    const configured = config.tagTemplate.replace(/\$\{prefix\}/g, formatVersionPrefix(config.versionPrefix));
    if (configured !== shape.pattern) {
      result.differences.push({ key: 'tagTemplate', value: shape.pattern, evidence: fromTags, configured });
    }
    const configuredPerPackage = config.packageSpecificTags ?? false;
    if (configuredPerPackage !== perPackage) {
      result.differences.push({
        key: 'packageSpecificTags',
        value: perPackage,
        evidence: fromTags,
        configured: configuredPerPackage,
      });
    }

    if (perPackage) {
      const distinct = [...new Map(versions.map((pkg) => [pkg.version, pkg])).values()];
      if (distinct.length > 1) {
        const [a, b] = distinct;
        const evidence = `the packages' versions, such as ${a.name} ${a.version} and ${b.name} ${b.version}`;
        add({ key: 'sync', value: false, evidence }, config.sync);
      } else {
        result.lockstep = versions.length > 1;
      }
    }
  } else {
    result.newSeries = `ReleaseKit's tags end with their version and hold no other, which ${shape.label} doesn't`;
  }
  // The record has entries for the private packages whatever the tags' shape, so the config versions them either way.
  if (privateTags.length > 0) {
    const evidence = `private packages' tags, such as ${privateTags.join(', ')}`;
    add({ key: 'includePrivate', value: true, evidence }, config.includePrivate ?? false);
    // includePrivate takes in every private package, so the ones the tags don't show were released stay out.
    if (untaggedPrivate.length > 0) {
      const skip = config.skip ?? [];
      add(
        { key: 'skip', value: [...skip, ...untaggedPrivate], evidence: 'private packages with no release tag' },
        skip,
      );
    }
  }
  return result;
}
