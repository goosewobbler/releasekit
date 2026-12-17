import * as fs from 'node:fs';
import * as path from 'node:path';
import { findConfigFile, loadConfig } from '@releasekit/config';
import { EXIT_CODES, error, info, success, warn } from '@releasekit/core';
import { detectMonorepo } from '@releasekit/notes';
import {
  BaseVersionError,
  type InitRecordOptions,
  type InitRecordResult,
  type InitSetting,
  initVersionRecord,
  VersionErrorCode,
} from '@releasekit/version';
import { Command } from 'commander';
import { runLabelsSync } from './labels-command.js';

const CI_GUIDE_URL = 'https://goosewobbler.github.io/releasekit/ci-setup';

const RECORD_FILE = 'releasekit.versions.json';

function printNextSteps(): void {
  info('');
  info('Next steps:');
  info(`  1. Review the config and ${RECORD_FILE}, and commit ${RECORD_FILE} on its own`);
  info('  2. Create the labels ReleaseKit relies on:  releasekit labels sync');
  info('  3. Preview a release without publishing:     releasekit --dry-run');
  info(`  4. Wire up CI — see the setup guide:          ${CI_GUIDE_URL}`);
}

const TAG_SETTINGS = new Set<InitSetting['key']>(['versionPrefix', 'tagTemplate', 'packageSpecificTags']);

async function writeRecord(options: InitRecordOptions): Promise<InitRecordResult> {
  const result = await initVersionRecord(options);
  if (result.written.length === 0 && result.skipped.length === 0) {
    info(`${RECORD_FILE} already has an entry for every package`);
    return result;
  }
  success(`Wrote ${RECORD_FILE}${result.source ? ` from ${result.source} tags` : ''}`);
  for (const { name, version, tag } of result.written) {
    info(`  ${name}: ${version} (${tag})`);
  }
  for (const { name, reason } of result.skipped) {
    warn(`  ${name}: no entry, so it starts from its manifest: ${reason}`);
  }
  return result;
}

function reportSettings(result: InitRecordResult): void {
  if (result.settings.length > 0) {
    info("Settings that continue the repo's releases:");
    for (const { key, value, evidence } of result.settings) {
      info(`  ${key}: ${JSON.stringify(value)}, from ${evidence}`);
    }
  }
  if (result.settings.some(({ key }) => TAG_SETTINGS.has(key))) {
    info(
      "These keep the repo's tag format. Remove the tag settings to switch to ReleaseKit's tags, which start a new series.",
    );
  }
  if (result.lockstep) {
    info(
      'Every package has the same version, and sync keeps them on one. Set version.sync to false to version them independently.',
    );
  }
}

function reportDifferences(configPath: string, result: InitRecordResult): void {
  if (result.differences.length === 0) {
    return;
  }
  warn(`${configPath} differs from the repo's releases:`);
  for (const { key, value, evidence, configured } of result.differences) {
    warn(`  ${key}: ${JSON.stringify(value)} from ${evidence}, but the config gives ${JSON.stringify(configured)}`);
  }
}

function loadError(configPath: string): string | undefined {
  try {
    loadConfig({ configPath });
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function writeDefaultConfig(configPath: string, settings: InitSetting[] = []): void {
  let changelogMode: 'root' | 'packages' | 'both';
  try {
    const detected = detectMonorepo(process.cwd());
    changelogMode = detected.isMonorepo ? 'packages' : 'root';
    info(
      detected.isMonorepo
        ? 'Monorepo detected — using mode: packages'
        : 'Single-package repo detected — using mode: root',
    );
  } catch {
    changelogMode = 'root';
    info('Could not detect project type — using mode: root');
  }

  let packageName: string | undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf-8')) as { name?: string };
    packageName = pkg.name;
  } catch {
    // No package.json or unreadable: omit access.
  }
  const isScoped = packageName?.startsWith('@') ?? false;

  const defaultConfig = {
    $schema: 'https://goosewobbler.github.io/releasekit/schema.json',
    ...(settings.length > 0 ? { version: Object.fromEntries(settings.map(({ key, value }) => [key, value])) } : {}),
    notes: {
      changelog: {
        mode: changelogMode,
      },
    },
    publish: {
      npm: {
        enabled: true,
        ...(isScoped ? { access: 'public' } : {}),
      },
    },
  };

  fs.writeFileSync(configPath, JSON.stringify(defaultConfig, null, 2), 'utf-8');
  success(`Created ${configPath}`);
}

export function createInitCommand(): Command {
  return new Command('init')
    .description(`Create a default releasekit.config.json, and ${RECORD_FILE} from the repo's release tags`)
    .option('-f, --force', 'Overwrite existing config')
    .option('--tag-template <template>', "The release tags' shape, in tagTemplate's syntax")
    .option('--labels', 'Also run `labels sync` to create the required GitHub labels (requires a GitHub token)', false)
    .action(async (options) => {
      const existing = findConfigFile(process.cwd());
      const configPath = path.basename(existing ?? 'releasekit.config.json');
      const unreadable = existing && options.force ? loadError(existing) : undefined;

      if (unreadable) {
        warn(`Replacing ${configPath}, which doesn't load, so ${RECORD_FILE} ignores its settings: ${unreadable}`);
      }

      const keep = Boolean(existing && !options.force);
      let result: InitRecordResult | undefined;
      try {
        result = await writeRecord({
          tagTemplate: options.tagTemplate,
          followConfig: keep,
          ignoreConfig: Boolean(unreadable),
        });
      } catch (err) {
        if (BaseVersionError.isVersionError(err) && err.code === VersionErrorCode.PACKAGES_NOT_FOUND) {
          warn(`Not writing ${RECORD_FILE}: ${err.message}. Run init again once the project has a package.`);
        } else {
          error(`Could not write ${RECORD_FILE}: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(EXIT_CODES.GENERAL_ERROR);
        }
      }

      if (keep) {
        info(`Keeping the config at ${configPath}. Use --force to overwrite it.`);
        if (result) {
          reportDifferences(configPath, result);
        }
      } else {
        writeDefaultConfig(configPath, result?.settings);
        if (result) {
          reportSettings(result);
        }
      }
      if (result?.newSeries) {
        info(`ReleaseKit's tags start a new series: ${result.newSeries}.`);
      }

      // Opt-in so init stays a local generator unless the user asks for the remote label setup.
      if (options.labels) {
        try {
          await runLabelsSync({ config: undefined, projectDir: process.cwd() });
        } catch (err) {
          error(`Could not sync labels: ${err instanceof Error ? err.message : String(err)}`);
          info('Run `releasekit labels sync` once a GitHub token is available.');
        }
      }

      printNextSteps();
    });
}
